/**
 * Audit input never keeps a file payload or free text. Against migrated PostgreSQL with FORCE
 * row level security, as the NOSUPERUSER / NOBYPASSRLS runtime role.
 *
 * The tRPC audit middleware reads the raw input before the procedure's guards and schema run,
 * so a refused or invalid request is recorded with whatever it carried. A cashier (not an
 * administrator) sends an owner opening-stock upload and is refused; the owner sends the same
 * file under a name the schema refuses; a cashier saves a note whose text names a patient.
 * Each request runs in its own tenant transaction through the real routers and the real audit
 * writer, and the stored `audit_logs` rows are read back: no base64 and no typed text, only
 * the file's name, byte count and SHA-256 and the text's length and hash. Nothing in
 * `@/server/audit` is mocked.
 *
 * Fixture rows stay in the disposable database; audit rows are append-only.
 * Skipped unless TEST_DATABASE_URL names that role on a migrated disposable database.
 */
import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const describeIfDatabase = databaseUrl ? describe : describe.skip;

const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const ids = {
  org: `org_audpr_${suffix}`,
  ownerRole: `role_audpr_own_${suffix}`,
  cashierRole: `role_audpr_csh_${suffix}`,
  owner: `user_audpr_own_${suffix}`,
  cashier: `user_audpr_csh_${suffix}`,
};

type Person = { id: string; role: 'ADMIN' | 'EMPLOYEE' };
const owner: Person = { id: ids.owner, role: 'ADMIN' };
const cashier: Person = { id: ids.cashier, role: 'EMPLOYEE' };

/** Synthetic opening stock with a patient's phone number in it, as an owner might export. */
const CSV_BYTES = Buffer.from(
  'sku,qty,patient_phone\nPANADOL-500,10,+923001234567\nAMOXIL-250,4,+923007654321\n'
);
const CSV = CSV_BYTES.toString('base64');
const CSV_SHA256 = createHash('sha256').update(CSV_BYTES).digest('hex');
const NOTE_TEXT = `Synthetic patient ${suffix} reported dizziness after the second dose`;

const UPLOAD = 'pharmacyOwnerImport.upload';
const NOTE = 'notes.create';
const KHATA = 'pharmacySales.khataSignup';
const KHATA_NAME = `Synthetic Khata ${suffix}`;
const KHATA_PHONE = '+92 300 7654321';

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let flushAuditWritesForTest: typeof import('@/server/audit').flushAuditWritesForTest;
function mount(
  ownerImport: (typeof import('./pharmacy-owner-import'))['pharmacyOwnerImportRouter'],
  notes: (typeof import('./notes'))['notesRouter'],
  sales: (typeof import('./pharmacy-sales'))['pharmacySalesRouter'],
  router: (typeof import('../trpc'))['router']
) {
  return router({ pharmacyOwnerImport: ownerImport, notes, pharmacySales: sales });
}
let mounted: ReturnType<typeof mount>;
let disconnect: (() => Promise<void>) | null = null;

function context(db: unknown, user: Person) {
  return {
    db,
    entitlements: {
      organizationId: ids.org,
      vertical: 'PHARMACY',
      enabledModules: ['pharmacy-core', 'pharmacy-inventory', 'pharmacy-counter', 'notes', 'audit'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 2,
    },
    session: {
      expires: 'later',
      user: {
        id: user.id,
        name: user.id,
        role: user.role,
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId: ids.org,
      },
    },
    organization: { id: ids.org, vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as import('../trpc').TRPCContext;
}

type Api = ReturnType<ReturnType<typeof mount>['createCaller']>;
type Loose = Record<string, (input: unknown) => Promise<unknown>>;

/** One request in its own tenant transaction, the way the tRPC route runs it. */
function act<T>(user: Person, run: (api: Api) => Promise<T>): Promise<T> {
  return withTenantDb(ids.org, (db) => run(mounted.createCaller(context(db, user))), {
    timeout: 60_000,
  });
}

beforeAll(async () => {
  if (!databaseUrl) return;
  const scoped = await import('@/lib/tenancy/scoped-db');
  const { seedDepartments } = await import('@/lib/test-support/departments');
  const { PHARMACY_ROLE_TEMPLATES } = await import('@/lib/vertical-catalog');
  const { db } = await import('@/lib/db');
  mounted = mount(
    (await import('./pharmacy-owner-import')).pharmacyOwnerImportRouter,
    (await import('./notes')).notesRouter,
    (await import('./pharmacy-sales')).pharmacySalesRouter,
    (await import('../trpc')).router
  );
  withTenantDb = scoped.withTenantDb;
  flushAuditWritesForTest = (await import('@/server/audit')).flushAuditWritesForTest;
  disconnect = () => db.$disconnect();

  const [role] = await scoped.withPlatformDb((tx) =>
    tx.$queryRawUnsafe<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    )
  );
  expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
  const [auditTable] = await scoped.withPlatformDb((tx) =>
    tx.$queryRawUnsafe<Array<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>>(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'audit_logs'`
    )
  );
  expect(auditTable).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

  await scoped.withPlatformDb((tx) =>
    tx.$executeRawUnsafe(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
       VALUES ($1, $1, 'Audit payloads', 'Audit payloads', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
      ids.org
    )
  );
  await withTenantDb(ids.org, async (tx) => {
    await seedDepartments(tx, [ids.org], ['LEADERSHIP']);
    await tx.organizationRole.create({
      data: {
        id: ids.ownerRole,
        key: 'admin',
        name: 'Organization administrator',
        isSystem: true,
        permissions: { create: [{ capability: '*', effect: 'ALLOW' }] },
      },
    });
    await tx.organizationRole.create({
      data: {
        id: ids.cashierRole,
        key: `cashier-${suffix}`,
        name: 'Cashier',
        permissions: {
          create: PHARMACY_ROLE_TEMPLATES.find((r) => r.key === 'cashier')!.capabilities.map(
            (capability) => ({ capability, effect: 'ALLOW' as const })
          ),
        },
      },
    });
    for (const [person, roleId] of [
      [owner, ids.ownerRole],
      [cashier, ids.cashierRole],
    ] as const) {
      await tx.user.create({
        data: {
          id: person.id,
          name: person.id,
          email: `${person.id}@example.test`,
          department: 'LEADERSHIP',
          title: person.role === 'ADMIN' ? 'Administrator' : 'Cashier',
          role: person.role,
          status: 'ACTIVE',
          organizationRoleId: roleId,
        },
      });
    }
  });

  // Refused by the administrator gate before the procedure can skip its own input.
  await expect(
    act(cashier, (api) =>
      (api.pharmacyOwnerImport as unknown as Loose).upload({ fileName: 'stock.csv', content: CSV })
    )
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await flushAuditWritesForTest();
  // Refused by the input schema (not a .csv or .xlsx name), also before the procedure runs.
  await expect(
    act(owner, (api) =>
      (api.pharmacyOwnerImport as unknown as Loose).upload({ fileName: 'stock.txt', content: CSV })
    )
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await flushAuditWritesForTest();
  await act(cashier, (api) =>
    (api.notes as unknown as Loose).create({
      title: 'Counter note',
      contentJson: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: NOTE_TEXT }] }],
      },
    })
  );
  await flushAuditWritesForTest();
  // Refused by the input schema (no consent), before the resolver's own skipInput can run.
  await expect(
    act(cashier, (api) =>
      (api.pharmacySales as unknown as Loose).khataSignup({
        branchId: `br_audpr_${suffix}`,
        saleId: `sale_audpr_${suffix}`,
        displayName: KHATA_NAME,
        phone: KHATA_PHONE,
      })
    )
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await flushAuditWritesForTest();
}, 120_000);

afterAll(async () => {
  await disconnect?.();
});

async function rows(action: string) {
  return withTenantDb(ids.org, (tx) =>
    tx.auditLog.findMany({
      where: { organizationId: ids.org, action },
      select: {
        actorId: true,
        input: true,
        changes: true,
        result: true,
        metadata: true,
        outcome: true,
      },
      orderBy: { createdAt: 'asc' },
    })
  );
}

describeIfDatabase('audit input redaction (runtime role)', () => {
  it('a refused owner-import upload leaves no base64 in audit_logs.input', async () => {
    const uploads = await rows(UPLOAD);
    expect(uploads.map((row) => [row.actorId, row.outcome])).toEqual([
      [ids.cashier, 'FAILURE'],
      [ids.owner, 'FAILURE'],
    ]);
    for (const row of uploads) {
      const stored = JSON.stringify(row);
      expect(stored).not.toContain(CSV);
      expect(stored).not.toContain(CSV.slice(0, 32));
      expect(stored).not.toContain('923001234567');
      expect(row.input).toEqual({
        fileName: expect.stringMatching(/^stock\.(csv|txt)$/),
        content: { redacted: 'file', bytes: CSV_BYTES.length, sha256: CSV_SHA256 },
      });
    }
  });

  it('a saved note keeps none of its typed text in the audit row', async () => {
    const [note] = await rows(NOTE);
    expect(note?.outcome).toBe('SUCCESS');
    expect(JSON.stringify(note)).not.toContain('dizziness');
    expect(note?.input).toMatchObject({ title: 'Counter note' });
  });

  it('a Khata signup refused before its resolver keeps no name or phone', async () => {
    const [signup] = await rows(KHATA);
    expect(signup?.outcome).toBe('FAILURE');
    const stored = JSON.stringify(signup);
    expect(stored).not.toContain(KHATA_NAME);
    expect(stored).not.toContain('7654321');
    expect(signup?.input).toEqual({
      branchId: `br_audpr_${suffix}`,
      saleId: `sale_audpr_${suffix}`,
      displayName: { redacted: 'personal', length: KHATA_NAME.length },
      phone: { redacted: 'personal', length: KHATA_PHONE.length },
    });
  });
});
