// @vitest-environment node
/**
 * P26: prepaid cash through a drawer and the customer PIN reset on real PostgreSQL
 * (R3.3, R3.4, R3.5, R3.6, R3.9).
 *
 * Needs a fully migrated, disposable loopback database:
 * - TEST_DATABASE_URL: a LOGIN NOSUPERUSER NOBYPASSRLS runtime role (every service call runs here);
 * - PHARMACY_TEST_OWNER_DATABASE_URL: a role that can seed the tenant's parent rows.
 * Without both URLs the suite is skipped.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { formatUtcInstant } from '@/lib/utc-instant';
import {
  PREPAID_PIN_STALE,
  PREPAID_SETTINGS_STALE,
  PrepaidReferenceUsedError,
  publishPrepaidSettings,
  setPrepaidPin,
} from './prepaid-tiers';
import { PREPAID_REFUND_EXCEEDS_DRAWER, recordPrepaidCash } from './prepaid-cash';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
const suite = runtimeUrl && ownerUrl ? describe : describe.skip;

const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const id = (label: string) => `ppc_${label}_${suffix}`;
const t = {
  organizationId: id('org'),
  branchId: id('branch'),
  actorId: id('owner'),
  customerId: id('customer'),
  smallDrawerId: id('drawer_small'),
  bigDrawerId: id('drawer_big'),
};
const scope = { organizationId: t.organizationId, branchId: t.branchId, actorId: t.actorId };
const bronze = { name: 'Bronze', upfrontMinor: 10000, discountBasisPoints: 200 };

suite('P26 prepaid cash through a drawer on PostgreSQL', () => {
  let owner: pg.Client;
  let db: PrismaClient;
  const tenant = <T>(run: (tx: ScopedDb) => Promise<T>) =>
    db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('app.current_organization_id', ${t.organizationId}, true),
          set_config('app.is_platform_admin', 'false', true)`;
        return run(tx as ScopedDb);
      },
      { timeout: 30_000 }
    );
  /** The customer's PIN version now: what a payment form opened at this moment would carry. */
  const currentPinVersion = async () => {
    const { rows } = await owner.query(
      `SELECT "pinVersion" FROM pharmacy_prepaid_accounts
       WHERE "organizationId" = $1 AND "customerId" = $2`,
      [t.organizationId, t.customerId]
    );
    return (rows[0]?.pinVersion as number | undefined) ?? 0;
  };
  const record = async (
    drawerId: string,
    kind: 'PAYMENT' | 'REFUND',
    amountMinor: number,
    idempotencyKey = `${kind}-${randomUUID()}`,
    pin: { customerPin: string; expectedPinVersion: number } | undefined = undefined
  ) => {
    const customerPin =
      kind === 'PAYMENT'
        ? (pin ?? { customerPin: '4321', expectedPinVersion: await currentPinVersion() })
        : {};
    return tenant((tx) =>
      recordPrepaidCash(
        tx,
        scope,
        { id: drawerId },
        { customerId: t.customerId, kind, amountMinor, idempotencyKey, ...customerPin }
      )
    );
  };
  const balance = () =>
    tenant((tx) =>
      tx.pharmacyPrepaidAccount.findFirst({
        where: { organizationId: t.organizationId, customerId: t.customerId },
        select: { balanceMinor: true, refundableMinor: true },
      })
    );
  const movements = (drawerId: string) =>
    tenant((tx) =>
      tx.pharmacyDrawerMovement.findMany({
        where: { organizationId: t.organizationId, drawerSessionId: drawerId },
        select: { kind: true, amountMinor: true },
        orderBy: { createdAt: 'asc' },
      })
    );

  beforeAll(async () => {
    for (const url of [runtimeUrl!, ownerUrl!])
      if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(url).hostname))
        throw new Error('Refusing to run prepaid money probes against a non-local database.');
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: runtimeUrl }) });
    // Connected as a superuser or a BYPASSRLS role, every case below would pass for the wrong
    // reason: the policies would simply not apply. Refuse before seeding anything.
    const [role] = await db.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
    if (!role || role.rolsuper || role.rolbypassrls)
      throw new Error('TEST_DATABASE_URL must be a NOSUPERUSER NOBYPASSRLS runtime role.');
    // The owner seeds and inspects this suite's single tenant. Tenant tables force row-level
    // security for every role, so its session carries the tenant's organization scope; the
    // platform flag covers only the platform-owned organizations row.
    await owner.query(
      `SELECT set_config('app.is_platform_admin', 'true', false),
              set_config('app.current_organization_id', $1, false)`,
      [t.organizationId]
    );
    await owner.query(
      // The workspace keeps the schema's default currency (USD): prepaid cash must still post.
      `INSERT INTO organizations (id, slug, "legalName", "displayName", status, "updatedAt")
       VALUES ($1, $1, 'Prepaid cash fixture', 'Prepaid cash fixture', 'ACTIVE', now())`,
      [t.organizationId]
    );
    await owner.query(
      `INSERT INTO organization_departments (id, "organizationId", key, name, "updatedAt")
       VALUES ($1, $2, 'Owner', 'Owner', now())`,
      [`${t.organizationId}_department`, t.organizationId]
    );
    await owner.query(
      `INSERT INTO users (id, "organizationId", name, email, department, title, role, "updatedAt")
       VALUES ($1, $2, 'Owner', $3, 'Owner', 'Owner', 'ADMIN', now())`,
      [t.actorId, t.organizationId, `${t.actorId}@prepaid.test`]
    );
    await owner.query(
      `INSERT INTO pharmacy_branches
        (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
       VALUES ($1, $2, $1, 'Main', 'Synthetic address', 'Lahore', 'PB', now())`,
      [t.branchId, t.organizationId]
    );
    await owner.query(
      `INSERT INTO pharmacy_patients (id, "organizationId", "displayName", "updatedAt")
       VALUES ($1, $2, 'Prepaid customer', now())`,
      [`${t.customerId}_patient`, t.organizationId]
    );
    await owner.query(
      `INSERT INTO pharmacy_customers (id, "organizationId", "patientId", "displayName", "updatedAt")
       VALUES ($1, $2, $3, 'Prepaid customer', now())`,
      [t.customerId, t.organizationId, `${t.customerId}_patient`]
    );
    for (const [drawerId, device, floatMinor] of [
      [t.smallDrawerId, 'counter-small', 1000],
      [t.bigDrawerId, 'counter-big', 0],
    ] as const) {
      await owner.query(
        `INSERT INTO pharmacy_drawer_sessions
          (id, "organizationId", "branchId", "deviceId", "businessDate", "openingFloatMinor", "openedByActorId")
         VALUES ($1, $2, $3, $4, CURRENT_DATE, $5, $6)`,
        [drawerId, t.organizationId, t.branchId, device, floatMinor, t.actorId]
      );
      if (floatMinor)
        await owner.query(
          `INSERT INTO pharmacy_drawer_movements
            (id, "organizationId", "drawerSessionId", kind, "amountMinor", "actorId")
           VALUES ($1, $2, $3, 'OPENING_FLOAT', $4, $5)`,
          [`${drawerId}_float`, t.organizationId, drawerId, floatMinor, t.actorId]
        );
    }
  });

  afterAll(async () => {
    await db?.$disconnect();
    await owner?.end();
  });

  it('runs as a restricted role against ENABLE and FORCE row-level security on every table it writes', async () => {
    const [role] = await tenant(
      (tx) => tx.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean }[]>`
        SELECT rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname = current_user`
    );
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false, rolcanlogin: true });
    const tables = [
      'finance_journal_entries',
      'pharmacy_drawer_movements',
      'pharmacy_prepaid_accounts',
      'pharmacy_prepaid_entries',
      'pharmacy_prepaid_tier_versions',
    ];
    const { rows } = await owner.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
       WHERE relname = ANY($1) AND relkind = 'r' ORDER BY relname`,
      [tables]
    );
    expect(rows).toEqual(
      tables.map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true }))
    );
  });

  it('refuses a settings save made from a stale form, and keeps the newer settings (R3.6)', async () => {
    const save = (refundable: boolean, expectedVersion: number) =>
      tenant((tx) =>
        publishPrepaidSettings(tx, scope, { refundable, tiers: [bronze] }, expectedVersion)
      );
    expect(await save(true, 0)).toMatchObject({ version: 1, refundable: true });
    // A second tab opened on "no settings" saves after the first: refused, nothing written.
    await expect(save(false, 0)).rejects.toThrow(PREPAID_SETTINGS_STALE);
    const versions = await tenant((tx) =>
      tx.pharmacyPrepaidTierVersion.findMany({
        where: { organizationId: t.organizationId },
        select: { version: true, refundable: true },
      })
    );
    expect(versions).toEqual([{ version: 1, refundable: true }]);
    expect(await save(true, 1)).toMatchObject({ version: 2 });
  });

  it('records a retried payment from a reopened form once: one entry, one drawer movement, one journal (R3.4)', async () => {
    const key = `reopen-${randomUUID()}`;
    const first = await record(t.bigDrawerId, 'PAYMENT', 10000, key);
    const retry = await record(t.bigDrawerId, 'PAYMENT', 10000, key);
    expect(retry).toMatchObject({ id: first.id, replayed: true });
    expect(await balance()).toMatchObject({ balanceMinor: 10000 });
    expect(await movements(t.bigDrawerId)).toEqual([{ kind: 'PAID_IN', amountMinor: 10000 }]);
    const journals = await tenant((tx) =>
      tx.financeJournalEntry.findMany({
        where: { organizationId: t.organizationId, sourceKind: 'PHARMACY_PREPAID' },
        select: { sourceId: true },
      })
    );
    expect(journals).toEqual([{ sourceId: first.id }]);
    // S3: the same reference with different details says the first payment WAS recorded,
    // with its amount and time, and records nothing new.
    const refusal = record(t.bigDrawerId, 'PAYMENT', 12345, key);
    await expect(refusal).rejects.toBeInstanceOf(PrepaidReferenceUsedError);
    await expect(refusal).rejects.toThrow(
      `This payment reference was already used: an upfront payment of PKR 100.00 was recorded at ${formatUtcInstant(first.createdAt)}. That record stands; nothing new was recorded.`
    );
    expect(await balance()).toMatchObject({ balanceMinor: 10000 });
    expect(await movements(t.bigDrawerId)).toEqual([{ kind: 'PAID_IN', amountMinor: 10000 }]);
  });

  it('posts prepaid cash in the currency of every other pharmacy cash posting, whatever the workspace default (R3.5)', async () => {
    const { rows } = await owner.query(`SELECT currency FROM organizations WHERE id = $1`, [
      t.organizationId,
    ]);
    expect(rows).toEqual([{ currency: 'USD' }]);
    // Tenders, refunds and the day close post through postJournalEntry's default; prepaid cash,
    // and the wallet spend that later releases it, are booked in that same currency.
    const journals = await tenant((tx) =>
      tx.financeJournalEntry.findMany({
        where: { organizationId: t.organizationId, sourceKind: 'PHARMACY_PREPAID' },
        select: { currency: true },
      })
    );
    expect(journals).toEqual([{ currency: 'PKR' }]);
  });

  it('refuses a refund larger than the drawer’s expected cash, and changes nothing (R3.3)', async () => {
    // The customer holds 100.00 refundable, but the small drawer holds only its 10.00 float.
    await expect(record(t.smallDrawerId, 'REFUND', 5000)).rejects.toThrow(
      PREPAID_REFUND_EXCEEDS_DRAWER
    );
    expect(await balance()).toEqual({ balanceMinor: 10000, refundableMinor: 10000 });
    expect(await movements(t.smallDrawerId)).toEqual([
      { kind: 'OPENING_FLOAT', amountMinor: 1000 },
    ]);
    // Exactly the expected cash may be paid out.
    await record(t.smallDrawerId, 'REFUND', 1000);
    expect(await balance()).toEqual({ balanceMinor: 9000, refundableMinor: 9000 });
    expect(await movements(t.smallDrawerId)).toEqual([
      { kind: 'OPENING_FLOAT', amountMinor: 1000 },
      { kind: 'PAID_OUT', amountMinor: 1000 },
    ]);
    // The drawer is now empty: even one paisa is refused.
    await expect(record(t.smallDrawerId, 'REFUND', 1)).rejects.toThrow(
      PREPAID_REFUND_EXCEEDS_DRAWER
    );
  });

  it('refuses a delayed older PIN reset: the newer PIN and its lockout counters stay (R3.9)', async () => {
    const pinState = () =>
      owner
        .query(
          `SELECT "spendPinHash", "pinFailedAttempts", "pinVersion" FROM pharmacy_prepaid_accounts
           WHERE "organizationId" = $1 AND "customerId" = $2`,
          [t.organizationId, t.customerId]
        )
        .then((result) => result.rows[0]);
    const reset = (pin: string, expectedPinVersion: number) =>
      tenant((tx) =>
        setPrepaidPin(tx, scope, { customerId: t.customerId, pin, expectedPinVersion })
      );
    const opened = (await pinState()).pinVersion as number;
    // Two reset forms are opened on the same PIN. The newer one arrives first.
    await reset('5555', opened);
    const newer = await pinState();
    expect(newer.pinVersion).toBe(opened + 1);
    // The customer then mistypes their new PIN three times.
    await owner.query(
      `UPDATE pharmacy_prepaid_accounts SET "pinFailedAttempts" = 3
       WHERE "organizationId" = $1 AND "customerId" = $2`,
      [t.organizationId, t.customerId]
    );
    const audits = () =>
      tenant((tx) =>
        tx.auditLog.count({
          where: { organizationId: t.organizationId, action: 'pharmacy.prepaid.pinSet' },
        })
      );
    const auditsBefore = await audits();
    // The delayed older reset arrives: refused, nothing changes and nothing is audited as set.
    await expect(reset('6666', opened)).rejects.toThrow(PREPAID_PIN_STALE);
    expect(await pinState()).toEqual({ ...newer, pinFailedAttempts: 3 });
    expect(await audits()).toBe(auditsBefore);
  });

  it('refuses a delayed payment that sets a PIN over a newer reset, and records nothing (R3.9)', async () => {
    const pinHash = async () =>
      (
        await owner.query(
          `SELECT "spendPinHash", "pinVersion" FROM pharmacy_prepaid_accounts
           WHERE "organizationId" = $1 AND "customerId" = $2`,
          [t.organizationId, t.customerId]
        )
      ).rows[0];
    // A payment form (with a new customer PIN) and a reset form are opened on the same PIN.
    const opened = await currentPinVersion();
    await tenant((tx) =>
      setPrepaidPin(tx, scope, {
        customerId: t.customerId,
        pin: '7777',
        expectedPinVersion: opened,
      })
    );
    const afterReset = await pinHash();
    const balanceBefore = await balance();
    const movementsBefore = await movements(t.bigDrawerId);
    // The delayed payment arrives: refused as a whole, so no money is recorded either.
    await expect(
      record(t.bigDrawerId, 'PAYMENT', 3000, `delayed-${randomUUID()}`, {
        customerPin: '8888',
        expectedPinVersion: opened,
      })
    ).rejects.toThrow(PREPAID_PIN_STALE);
    expect(await pinHash()).toEqual(afterReset);
    expect(await balance()).toEqual(balanceBefore);
    expect(await movements(t.bigDrawerId)).toEqual(movementsBefore);
  });

  describe('at the same moment, through the drawer lock the router takes', () => {
    const raceDrawerId = id('drawer_race');
    const otherCustomerId = id('customer_b');
    beforeAll(async () => {
      await owner.query(
        `INSERT INTO pharmacy_drawer_sessions
          (id, "organizationId", "branchId", "deviceId", "businessDate", "openingFloatMinor", "openedByActorId")
         VALUES ($1, $2, $3, $4, CURRENT_DATE, 1000, $5)`,
        [raceDrawerId, t.organizationId, t.branchId, 'counter-race', t.actorId]
      );
      await owner.query(
        `INSERT INTO pharmacy_drawer_movements
          (id, "organizationId", "drawerSessionId", kind, "amountMinor", "actorId")
         VALUES ($1, $2, $3, 'OPENING_FLOAT', 1000, $4)`,
        [`${raceDrawerId}_float`, t.organizationId, raceDrawerId, t.actorId]
      );
      // A second customer: the customer lock does not serialize two customers, only the day lock does.
      await owner.query(
        `INSERT INTO pharmacy_patients (id, "organizationId", "displayName", "updatedAt")
         VALUES ($1, $2, 'Second prepaid customer', now())`,
        [`${otherCustomerId}_patient`, t.organizationId]
      );
      await owner.query(
        `INSERT INTO pharmacy_customers (id, "organizationId", "patientId", "displayName", "updatedAt")
         VALUES ($1, $2, $3, 'Second prepaid customer', now())`,
        [otherCustomerId, t.organizationId, `${otherCustomerId}_patient`]
      );
      await tenant((tx) =>
        recordPrepaidCash(
          tx,
          scope,
          { id: t.bigDrawerId },
          {
            customerId: otherCustomerId,
            kind: 'PAYMENT',
            amountMinor: 2000,
            idempotencyKey: `fund-${randomUUID()}`,
            customerPin: '2468',
            expectedPinVersion: 0,
          }
        )
      );
    });
    /**
     * The router's order: take the drawer day's advisory lock (the key lockPharmacyDay uses),
     * then record, in one transaction. The lock is taken with $executeRaw because this
     * suite's plain client cannot read lockPharmacyDay's void result.
     */
    const locked = (
      kind: 'PAYMENT' | 'REFUND',
      amountMinor: number,
      idempotencyKey: string,
      customerId = t.customerId
    ) =>
      tenant(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${t.organizationId}:${t.branchId}:${new Date().toISOString().slice(0, 10)}`}))`;
        return recordPrepaidCash(
          tx,
          scope,
          { id: raceDrawerId },
          { customerId, kind, amountMinor, idempotencyKey }
        );
      });

    it('lets only one of two customers’ refunds that together exceed the drawer’s cash through (R3.3)', async () => {
      const total = async () => {
        const { rows } = await owner.query(
          `SELECT sum("balanceMinor")::int AS balance FROM pharmacy_prepaid_accounts
           WHERE "organizationId" = $1 AND "customerId" = ANY($2)`,
          [t.organizationId, [t.customerId, otherCustomerId]]
        );
        return rows[0].balance as number;
      };
      const before = await total();
      const results = await Promise.allSettled([
        locked('REFUND', 700, `race-a-${randomUUID()}`),
        locked('REFUND', 700, `race-b-${randomUUID()}`, otherCustomerId),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const refused = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(refused).toHaveLength(1);
      expect(String(refused[0]!.reason)).toContain(PREPAID_REFUND_EXCEEDS_DRAWER);
      expect(await movements(raceDrawerId)).toEqual([
        { kind: 'OPENING_FLOAT', amountMinor: 1000 },
        { kind: 'PAID_OUT', amountMinor: 700 },
      ]);
      // The refunded 700 left the balance once, so it cannot be spent or refunded again.
      expect(await total()).toBe(before - 700);
    });

    it('records two payments sent with the same reference once (R3.4)', async () => {
      const before = await balance();
      const key = `race-pay-${randomUUID()}`;
      const results = await Promise.all([
        locked('PAYMENT', 2500, key),
        locked('PAYMENT', 2500, key),
      ]);
      expect(results.filter((r) => r.replayed)).toHaveLength(1);
      expect(results[0]!.id).toBe(results[1]!.id);
      expect(await balance()).toEqual({
        balanceMinor: before!.balanceMinor + 2500,
        refundableMinor: before!.refundableMinor + 2500,
      });
      const paidIn = (await movements(raceDrawerId)).filter((m) => m.kind === 'PAID_IN');
      expect(paidIn).toEqual([{ kind: 'PAID_IN', amountMinor: 2500 }]);
    });
  });
});
