// @vitest-environment node
import { randomUUID } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PrismaClient } from '@/generated/prisma/client';

const mocks = vi.hoisted(() => ({ runtimeDb: null as PrismaClient | null }));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: async <T>(organizationId: string, run: (db: PrismaClient) => Promise<T>) =>
    mocks.runtimeDb!.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(
        `SELECT set_config('app.current_organization_id', $1, true),
                set_config('app.is_platform_admin', 'false', true)`,
        organizationId
      );
      return run(tx as unknown as PrismaClient);
    }),
}));

import { sendClaimedMessage } from './message-log';

const databaseUrl = process.env.DATABASE_URL;
const describeIfDatabase = databaseUrl ? describe : describe.skip;
const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const role = `whatsapp_consent_${suffix}`;
const password = randomUUID();
const orgA = `whatsapp_consent_org_a_${suffix}`;
const orgB = `whatsapp_consent_org_b_${suffix}`;
const patientA = `whatsapp_consent_patient_a_${suffix}`;
const patientB = `whatsapp_consent_patient_b_${suffix}`;
const customerA = `whatsapp_consent_customer_a_${suffix}`;
const customerB = `whatsapp_consent_customer_b_${suffix}`;
const admin = databaseUrl ? new pg.Client({ connectionString: databaseUrl }) : null;
let roleCreated = false;
let stop: pg.Client | null = null;
let sender: pg.Client | null = null;

async function beginTenant(client: pg.Client, organizationId: string) {
  await client.query('BEGIN');
  await client.query(`SELECT set_config('app.current_organization_id', $1, true)`, [
    organizationId,
  ]);
  await client.query(`SELECT set_config('app.is_platform_admin', 'false', true)`);
}

async function claim(
  client: pg.Client,
  id: string,
  customerId: string | null = null,
  kind = customerId ? 'REFILL_REMINDER' : 'ORDER_CONFIRMATION'
) {
  await beginTenant(client, orgA);
  // A real reservation carries the reserved marker; only it may be sent.
  await client.query(
    `INSERT INTO pharmacy_message_logs
       (id, "organizationId", "customerId", direction, kind, status, error, "dedupeKey", "updatedAt")
     VALUES ($1, $2, $3, 'OUTBOUND', $4, 'PENDING', 'SEND_RESERVED', $1, now())`,
    [id, orgA, customerId, kind]
  );
  await client.query('COMMIT');
}

async function drain(logId: string, customerId: string, send: () => Promise<never>) {
  return sendClaimedMessage(
    {
      organizationId: orgA,
      customerId,
      kind: 'REFILL_REMINDER',
      dedupeKey: logId,
    },
    logId,
    send
  );
}

describeIfDatabase('WhatsApp consent send race (restricted PostgreSQL)', () => {
  beforeAll(async () => {
    await admin!.connect();
    // If seeding fails, ending this connection rolls back the temporary role too.
    await admin!.query('BEGIN');
    await admin!.query(
      `CREATE ROLE "${role}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`
    );
    await admin!.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
    await admin!.query(
      `GRANT SELECT, INSERT, UPDATE ON pharmacy_customers, pharmacy_message_logs TO "${role}"`
    );
    await admin!.query(`GRANT SELECT, UPDATE ON pharmacy_patients TO "${role}"`);

    await admin!.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
    await admin!.query(
      `INSERT INTO organizations
         (id, slug, "legalName", "displayName", status, "deploymentMode", "createdAt", "updatedAt")
       VALUES ($1, $1, $1, $1, 'ACTIVE', 'SHARED', now(), now()),
              ($2, $2, $2, $2, 'ACTIVE', 'SHARED', now(), now())`,
      [orgA, orgB]
    );
    await admin!.query(
      `INSERT INTO pharmacy_patients (id, "organizationId", "displayName", "updatedAt")
       VALUES ($1, $2, 'Tenant A', now()), ($3, $4, 'Tenant B', now())`,
      [patientA, orgA, patientB, orgB]
    );
    await admin!.query(
      `INSERT INTO pharmacy_customers
         (id, "organizationId", "patientId", "displayName", "whatsappOptIn", "updatedAt")
       VALUES ($1, $2, $3, 'Tenant A', true, now()),
              ($4, $5, $6, 'Tenant B', true, now())`,
      [customerA, orgA, patientA, customerB, orgB, patientB]
    );
    await admin!.query('COMMIT');
    roleCreated = true;

    const runtimeUrl = new URL(databaseUrl!);
    runtimeUrl.username = role;
    runtimeUrl.password = password;
    mocks.runtimeDb = new PrismaClient({
      adapter: new PrismaPg({ connectionString: runtimeUrl.toString(), max: 4 }),
    });
    stop = new pg.Client({ connectionString: runtimeUrl.toString() });
    sender = new pg.Client({ connectionString: runtimeUrl.toString() });
    await Promise.all([stop.connect(), sender.connect()]);
    for (const client of [stop!, sender!]) {
      const posture = await client.query(
        `SELECT rolcanlogin, rolsuper, rolbypassrls
         FROM pg_roles WHERE rolname = current_user`
      );
      expect(posture.rows).toEqual([{ rolcanlogin: true, rolsuper: false, rolbypassrls: false }]);
    }
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([stop?.query('ROLLBACK'), sender?.query('ROLLBACK')]);
    await Promise.allSettled([stop?.end(), sender?.end()]);
    await mocks.runtimeDb?.$disconnect();
    if (!admin) return;
    try {
      if (!roleCreated) return;
      await admin.query('BEGIN');
      await admin.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
      await admin.query(`DELETE FROM organizations WHERE id IN ($1, $2)`, [orgA, orgB]);
      // The fixture owns no objects. PostgreSQL 16 can grant CREATEROLE
      // without SET ROLE, in which case DROP OWNED fails after every run.
      await admin.query(
        `REVOKE SELECT, INSERT, UPDATE ON pharmacy_customers, pharmacy_message_logs FROM "${role}"`
      );
      await admin.query(`REVOKE SELECT, UPDATE ON pharmacy_patients FROM "${role}"`);
      await admin.query(`REVOKE USAGE ON SCHEMA public FROM "${role}"`);
      await admin.query(`DROP ROLE "${role}"`);
      await admin.query('COMMIT');
    } finally {
      await admin.end();
    }
  });

  it('suppresses a claimed reminder after a committed opt-out and isolates tenants', async () => {
    const logId = `claimed_then_stopped_${suffix}`;
    await claim(sender!, logId, customerA);

    await beginTenant(stop!, orgA);
    await stop!.query(
      `UPDATE pharmacy_customers SET "whatsappOptIn" = false, "updatedAt" = now()
       WHERE id = $1`,
      [customerA]
    );
    await stop!.query('COMMIT');

    const send = vi.fn<() => Promise<never>>();
    expect(await drain(logId, customerA, send)).toBe('PREPARED');
    expect(send).not.toHaveBeenCalled();
    await beginTenant(sender!, orgA);
    expect(
      (
        await sender!.query(`SELECT status, error FROM pharmacy_message_logs WHERE id = $1`, [
          logId,
        ])
      ).rows
    ).toEqual([{ status: 'IGNORED', error: 'OPTED_OUT_BEFORE_SEND' }]);
    expect(
      (await sender!.query(`SELECT id FROM pharmacy_customers WHERE id = $1`, [customerB])).rows
    ).toEqual([]);
    await sender!.query('COMMIT');
  });

  it('rechecks consent after waiting behind a STOP row lock', async () => {
    const logId = `overlapping_stop_${suffix}`;
    await beginTenant(stop!, orgA);
    await stop!.query(
      `UPDATE pharmacy_customers SET "whatsappOptIn" = true, "updatedAt" = now() WHERE id = $1`,
      [customerA]
    );
    await stop!.query('COMMIT');
    await claim(sender!, logId, customerA);

    await beginTenant(stop!, orgA);
    await stop!.query(
      `UPDATE pharmacy_customers SET "whatsappOptIn" = false, "updatedAt" = now() WHERE id = $1`,
      [customerA]
    );
    const send = vi.fn<() => Promise<never>>();
    const draining = drain(logId, customerA, send);
    const stateBeforeCommit = await Promise.race([
      draining.then(() => 'completed'),
      new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 100)),
    ]);
    expect(stateBeforeCommit).toBe('blocked');

    await stop!.query('COMMIT');
    expect(await draining).toBe('PREPARED');
    expect(send).not.toHaveBeenCalled();
    await beginTenant(sender!, orgA);
    expect(
      (
        await sender!.query(`SELECT status, error FROM pharmacy_message_logs WHERE id = $1`, [
          logId,
        ])
      ).rows
    ).toEqual([{ status: 'IGNORED', error: 'OPTED_OUT_BEFORE_SEND' }]);
    await sender!.query('COMMIT');
  });

  const accepted = { providerMessageId: 'real-1', acceptedByProvider: true };
  const slowSend = (calls: { count: number }) => async () => {
    calls.count += 1;
    await new Promise((resolve) => setTimeout(resolve, 100));
    return accepted;
  };
  const statusOf = async (logId: string) => {
    await beginTenant(sender!, orgA);
    const rows = (
      await sender!.query(`SELECT status, error FROM pharmacy_message_logs WHERE id = $1`, [logId])
    ).rows;
    await sender!.query('COMMIT');
    return rows;
  };

  it('cancels an English Khata reminder after waiting for a committed switch to Urdu', async () => {
    const logId = `khata_language_${suffix}`;
    await beginTenant(stop!, orgA);
    await stop!.query(
      `UPDATE pharmacy_customers SET "whatsappOptIn" = true, "preferredLanguage" = 'en'
       WHERE id = $1`,
      [customerA]
    );
    await stop!.query('COMMIT');
    await claim(sender!, logId, customerA, 'KHATA_REMINDER');

    const entry = {
      organizationId: orgA,
      customerId: customerA,
      kind: 'KHATA_REMINDER' as const,
      dedupeKey: logId,
    };
    const send = vi.fn(async () => accepted);
    const deliver = () => sendClaimedMessage(entry, logId, send, false, 'en');

    // Hold the preference write until the sender actually waits on this transaction.
    await beginTenant(stop!, orgA);
    await stop!.query(`UPDATE pharmacy_customers SET "preferredLanguage" = 'ur' WHERE id = $1`, [
      customerA,
    ]);
    const attempt = deliver();
    let blocked = false;
    try {
      for (let i = 0; i < 100 && !blocked; i++) {
        const state = await stop!.query(
          `SELECT EXISTS(SELECT 1 FROM pg_stat_activity
             WHERE usename = current_user AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`
        );
        blocked = state.rows[0].waiting;
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      await stop!.query('COMMIT');
    }
    expect(await attempt).toBe('LANGUAGE_CHANGED');
    expect(blocked).toBe(true);
    expect(await deliver()).toBe('DUPLICATE');
    expect(send).not.toHaveBeenCalled();
    expect(await statusOf(logId)).toEqual([
      { status: 'CANCELLED_STALE', error: 'LANGUAGE_CHANGED_BEFORE_SEND' },
    ]);
  });

  it('lets only one of several concurrent sends for one log row reach the provider', async () => {
    const logId = `concurrent_plain_${suffix}`;
    await claim(sender!, logId);
    const calls = { count: 0 };
    const entry = { organizationId: orgA, kind: 'ORDER_CONFIRMATION' as const, dedupeKey: logId };
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => sendClaimedMessage(entry, logId, slowSend(calls)))
    );
    expect(calls.count).toBe(1);
    expect(outcomes.filter((outcome) => outcome === 'SENT')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === 'DUPLICATE')).toHaveLength(4);
    expect(await statusOf(logId)).toEqual([{ status: 'SENT', error: null }]);
  });

  it('lets only one of two concurrent consent-checked sends reach the provider', async () => {
    const logId = `concurrent_consent_${suffix}`;
    await beginTenant(stop!, orgA);
    await stop!.query(
      `UPDATE pharmacy_customers SET "whatsappOptIn" = true, "updatedAt" = now() WHERE id = $1`,
      [customerA]
    );
    await stop!.query('COMMIT');
    await claim(sender!, logId, customerA);
    const calls = { count: 0 };
    const entry = {
      organizationId: orgA,
      customerId: customerA,
      kind: 'REFILL_REMINDER' as const,
      dedupeKey: logId,
    };
    const outcomes = await Promise.all([
      sendClaimedMessage(entry, logId, slowSend(calls)),
      sendClaimedMessage(entry, logId, slowSend(calls)),
    ]);
    expect(calls.count).toBe(1);
    expect([...outcomes].sort()).toEqual(['DUPLICATE', 'SENT']);
  });

  it('never sends again after an unknown outcome, and may retry after a definitive rejection', async () => {
    const unknownId = `retry_unknown_${suffix}`;
    await claim(sender!, unknownId);
    const entryFor = (id: string) => ({
      organizationId: orgA,
      kind: 'ORDER_CONFIRMATION' as const,
      dedupeKey: id,
    });
    await expect(
      sendClaimedMessage(entryFor(unknownId), unknownId, async () => {
        throw new Error('connection dropped');
      })
    ).resolves.toBe('UNKNOWN');
    const again = vi.fn(async () => accepted);
    await expect(sendClaimedMessage(entryFor(unknownId), unknownId, again)).resolves.toBe(
      'DUPLICATE'
    );
    expect(again).not.toHaveBeenCalled();

    const { WhatsAppProviderError } = await import('./provider');
    const rejectedId = `retry_rejected_${suffix}`;
    await claim(sender!, rejectedId);
    await expect(
      sendClaimedMessage(entryFor(rejectedId), rejectedId, async () => {
        throw new WhatsAppProviderError('NOT_CONFIGURED');
      })
    ).resolves.toBe('FAILED');
    const second = vi.fn(async () => accepted);
    await expect(sendClaimedMessage(entryFor(rejectedId), rejectedId, second)).resolves.toBe(
      'SENT'
    );
    expect(second).toHaveBeenCalledOnce();
  });

  it('keeps a SENT row SENT when a late caller finds the customer opted out', async () => {
    const logId = `late_opted_out_${suffix}`;
    await beginTenant(stop!, orgA);
    await stop!.query(
      `UPDATE pharmacy_customers SET "whatsappOptIn" = true, "updatedAt" = now() WHERE id = $1`,
      [customerA]
    );
    await stop!.query('COMMIT');
    await claim(sender!, logId, customerA);
    const first = vi.fn(async () => accepted);
    const entry = {
      organizationId: orgA,
      customerId: customerA,
      kind: 'REFILL_REMINDER' as const,
      dedupeKey: logId,
    };
    await expect(sendClaimedMessage(entry, logId, first)).resolves.toBe('SENT');

    await beginTenant(stop!, orgA);
    await stop!.query(
      `UPDATE pharmacy_customers SET "whatsappOptIn" = false, "updatedAt" = now() WHERE id = $1`,
      [customerA]
    );
    await stop!.query('COMMIT');

    const late = vi.fn(async () => accepted);
    await expect(sendClaimedMessage(entry, logId, late)).resolves.toBe('DUPLICATE');
    expect(late).not.toHaveBeenCalled();
    expect(await statusOf(logId)).toEqual([{ status: 'SENT', error: null }]);
  });

  it('never sends a row an earlier release left PENDING without a marker', async () => {
    const logId = `legacy_pending_${suffix}`;
    await beginTenant(sender!, orgA);
    await sender!.query(
      `INSERT INTO pharmacy_message_logs
         (id, "organizationId", direction, kind, status, "dedupeKey", "updatedAt")
       VALUES ($1, $2, 'OUTBOUND', 'ORDER_CONFIRMATION', 'PENDING', $1, now())`,
      [logId, orgA]
    );
    await sender!.query('COMMIT');
    const entry = { organizationId: orgA, kind: 'ORDER_CONFIRMATION' as const, dedupeKey: logId };
    const send = vi.fn(async () => accepted);
    await expect(sendClaimedMessage(entry, logId, send)).resolves.toBe('DUPLICATE');
    expect(send).not.toHaveBeenCalled();
    expect(await statusOf(logId)).toEqual([{ status: 'PENDING', error: null }]);
  });
});
