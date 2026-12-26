// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const org = 'shop-' + randomUUID();
const rival = 'shop-' + randomUUID();
type Scope = { organizationId: string; branchId: string };
let tenant: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let store: typeof import('./index');
let home: Scope, other: Scope, foreign: Scope;
let sent: string;

async function branch(organizationId = org): Promise<Scope> {
  const { id } = await tenant(organizationId, (db) =>
    db.pharmacyBranch.create({
      data: {
        organizationId,
        name: 'Test',
        code: randomUUID(),
        addressLine: 'Test',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    })
  );
  return { organizationId, branchId: id };
}

function run<T>(scope: Scope, action: (db: ScopedDb) => Promise<T>) {
  return tenant(scope.organizationId, async (db) => {
    await db.$queryRaw`SELECT set_config('app.current_branch_id', ${scope.branchId}, true)`;
    return action(db);
  });
}

async function code(phone: string, scope = home) {
  sent = '';
  expect(await run(scope, (db) => store.startStoreOtp(db, scope, phone))).toBe(true);
  expect(sent).toMatch(/^\d{6}$/);
  return sent;
}

function verify(phone: string, otp: string, scope = home) {
  return run(scope, (db) =>
    store.verifyStoreOtp(db, scope, { phone, otp, displayName: ' New shopper ' })
  );
}

function read(token: string, scope = home) {
  return run(scope, (db) => store.readStoreSession(db, scope, token));
}

function seed(phone: string, active = true, organizationId = org) {
  return tenant(organizationId, async (db) => {
    const patient = await db.pharmacyPatient.create({
      data: { organizationId, displayName: 'Existing', phone },
    });
    return db.pharmacyCustomer.create({
      data: { organizationId, patientId: patient.id, displayName: 'Existing', active },
    });
  });
}

describe.skipIf(!url)('shop identity under PostgreSQL row-level security', () => {
  beforeAll(async () => {
    vi.stubEnv('AUTH_SECRET', randomUUID());
    vi.stubEnv('RATE_LIMIT_STORE', 'memory');
    vi.stubEnv('PHARMACY_WHATSAPP_PROVIDER', 'meta');
    vi.stubEnv('PHARMACY_WHATSAPP_LIVE_SEND', 'approved');
    vi.stubEnv('PHARMACY_WHATSAPP_ORGANIZATION_ID', org);
    vi.stubEnv('PHARMACY_WHATSAPP_TEMPLATE_PORTAL_SIGN_IN_CODE', 'synthetic_code');
    vi.stubEnv('PHARMACY_WHATSAPP_PHONE_NUMBER_ID', 'synthetic');
    vi.stubEnv('PHARMACY_WHATSAPP_ACCESS_TOKEN', 'synthetic');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network forbidden')));
    const { MetaWhatsAppProvider } = await import('../../whatsapp/provider');
    vi.spyOn(MetaWhatsAppProvider.prototype, 'sendTemplate').mockImplementation(async (input) => {
      sent = input.parameters[0]!;
      return { providerMessageId: randomUUID(), acceptedByProvider: true };
    });
    const tenancy = await import('@/lib/tenancy/scoped-db');
    tenant = tenancy.withTenantDb;
    await assertRlsEnforcingRole(tenancy.withPlatformDb);
    store = await import('./index');
    await tenancy.withPlatformDb((db) =>
      db.organization.createMany({
        data: [org, rival].map((id) => ({
          id,
          slug: id,
          legalName: id,
          displayName: id,
          vertical: 'PHARMACY' as const,
          status: 'ACTIVE' as const,
        })),
      })
    );
    home = await branch();
    other = await branch();
    foreign = await branch(rival);
  }, 60_000);

  afterAll(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('consumes a code once, creates a minimal customer only after verification, and isolates sign-out', async () => {
    const phone = '+12025550101';
    const otp = await code(phone);
    expect(await run(home, (db) => db.pharmacyPatient.count({ where: { phone } }))).toBe(0);
    for (const scope of [other, foreign]) {
      expect(await run(scope, (db) => db.pharmacyStoreOtp.count())).toBe(0);
      expect(await verify(phone, otp, scope)).toBeNull();
    }
    const results = await Promise.all([verify(phone, otp), verify(phone, otp)]);
    const sessions = results.filter((s) => s !== null);
    expect(sessions).toHaveLength(1);
    const { token, customerId } = sessions[0]!;
    expect(await read(token)).toEqual({ customerId });
    await run(home, async (db) => {
      expect(
        await db.pharmacyCustomer.findUnique({
          where: { id: customerId },
          include: { patient: true },
        })
      ).toMatchObject({
        displayName: 'New shopper',
        phoneLast4: '0101',
        userId: null,
        loyaltyActive: false,
        whatsappOptIn: null,
        patient: { phone, displayName: 'New shopper' },
      });
      expect(await db.pharmacyCustomerPortalSession.count()).toBe(0);
      expect(await db.pharmacyCustomerPortalLink.count()).toBe(0);
      const stored = await db.pharmacyStoreSession.findFirstOrThrow({ where: { customerId } });
      expect(stored.tokenHash).not.toBe(token);
    });
    for (const scope of [other, foreign]) {
      expect(await read(token, scope)).toBeNull();
      await run(scope, (db) => store.signOutStore(db, scope, token));
    }
    expect(await read(token)).toEqual({ customerId });
    await run(home, (db) => store.signOutStore(db, home, token));
    expect(await read(token)).toBeNull();
  });

  it('links only an exact tenant phone match without overwriting names and rechecks the phone', async () => {
    const customer = await seed('۰۳۰۰ ۱۲۳-۴۵۶۷');
    await seed('+923001234567', true, rival);
    await seed('+923991234567');
    const otp = await code('03001234567');
    const session = await verify('00923001234567', otp);
    expect(session?.customerId).toBe(customer.id);
    expect(await read(session!.token)).toEqual({ customerId: customer.id });
    await run(home, async (db) => {
      expect(await db.pharmacyCustomer.findUnique({ where: { id: customer.id } })).toEqual(
        customer
      );
      await db.pharmacyPatient.update({
        where: { id: customer.patientId },
        data: { phone: '+12025550105' },
      });
    });
    expect(await read(session!.token)).toBeNull();
  });

  it('holds the session and verified identity stable through the checkout transaction', async () => {
    const phone = '+12025550116';
    const session = await verify(phone, await code(phone));
    const { token, customerId } = session!;
    const writable = () =>
      run(home, async (db) => {
        const sessions = await db.$queryRaw`
          SELECT id FROM pharmacy_store_sessions WHERE "customerId" = ${customerId}
          FOR UPDATE SKIP LOCKED`;
        const customers = await db.$queryRaw`
          SELECT id FROM pharmacy_customers WHERE id = ${customerId} FOR UPDATE SKIP LOCKED`;
        const patients = await db.$queryRaw`
          SELECT id FROM pharmacy_patients WHERE phone = ${phone} FOR UPDATE SKIP LOCKED`;
        return { sessions, customers, patients };
      });
    await run(home, async (db) => {
      expect(await store.readStoreSession(db, home, token)).toEqual({ customerId });
      expect(await writable()).toEqual({ sessions: [], customers: [], patients: [] });
    });
    for (const rows of Object.values(await writable())) expect(rows).toHaveLength(1);
  });

  it('serializes simultaneous first sign-ins at two branches', async () => {
    const phone = '+12025550102';
    const a = await code(phone);
    const b = await code(phone, other);
    const [one, two] = await Promise.all([verify(phone, a), verify(phone, b, other)]);
    expect(one).not.toBeNull();
    expect(two?.customerId).toBe(one!.customerId);
    expect(await run(home, (db) => db.pharmacyPatient.count({ where: { phone } }))).toBe(1);
  });

  it('refuses ambiguous, inactive and clinical-only records without creating or merging customers', async () => {
    await seed('+12025550111');
    await seed('1 (202) 555-0111');
    await seed('+12025550112', false);
    await run(home, (db) =>
      db.pharmacyPatient.create({
        data: { organizationId: org, displayName: 'Test', phone: '+12025550113' },
      })
    );
    const before = await run(home, (db) => db.pharmacyCustomer.count());
    for (const phone of ['12025550111', '12025550112', '12025550113']) {
      expect(await verify(phone, await code(phone))).toBeNull();
    }
    expect(await run(home, (db) => db.pharmacyCustomer.count())).toBe(before);
  });

  it('counts concurrent wrong guesses across a resend, locks the code and recovers after expiry', async () => {
    const scope = await branch();
    const phone = '+12025550114';
    const bad = (otp: string) => (otp === '000000' ? '111111' : '000000');
    const first = await code(phone, scope);
    await verify(phone, bad(first), scope);
    const second = await code(phone, scope);
    await Promise.all(Array.from({ length: 4 }, () => verify(phone, bad(second), scope)));
    expect(await verify(phone, second, scope)).toBeNull();
    sent = '';
    expect(await run(scope, (db) => store.startStoreOtp(db, scope, phone))).toBe(true);
    expect(sent).toBe('');
    await run(scope, async (db) => {
      expect((await db.pharmacyStoreOtp.findFirstOrThrow()).otpFailedAttempts).toBe(5);
      await db.pharmacyStoreOtp.updateMany({ data: { otpExpiresAt: new Date(0) } });
    });
    const fresh = await code(phone, scope);
    expect(await verify(phone, fresh, scope)).not.toBeNull();
  });

  it('rejects expired codes and sessions and permanently invalidates both on branch closure', async () => {
    const scope = await branch();
    const phone = '+12025550115';
    const expired = await code(phone, scope);
    await run(scope, (db) =>
      db.pharmacyStoreOtp.updateMany({ data: { otpExpiresAt: new Date(0) } })
    );
    expect(await verify(phone, expired, scope)).toBeNull();
    const first = await verify(phone, await code(phone, scope), scope);
    await run(scope, (db) =>
      db.pharmacyStoreSession.updateMany({ data: { expiresAt: new Date(0) } })
    );
    expect(await read(first!.token, scope)).toBeNull();
    const second = await verify(phone, await code(phone, scope), scope);
    const pending = await code(phone, scope);
    for (const active of [false, true]) {
      await run(scope, (db) =>
        db.pharmacyBranch.update({ where: { id: scope.branchId }, data: { active } })
      );
    }
    expect(await read(second!.token, scope)).toBeNull();
    expect(await verify(phone, pending, scope)).toBeNull();
  });
});
