import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import pg from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { generateTotpSecret } from '../../../src/lib/totp';
import { PHARMACY_MODULES } from '../../../src/lib/vertical-catalog';

export const payee = 'Journey 22 Synthetic Maintenance';
export const bill = { reference: 'J22-AP-01', supplierReference: 'J22-SUP-01', minor: 12_345 };
export const paymentReference = 'J22-CASH-01';
export const password = 'Journey22-synthetic-only!';

function enrolledSecret(key: Buffer) {
  // Match the server-only secret format for pre-enrolled synthetic actors. No approval is seeded.
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(generateTotpSecret(), 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`;
}

export async function seedJourney22() {
  if (process.env.STAGING_DEMO_SEED === '1') throw new Error('Journey 22 is local-only.');
  const connectionString = resolvePharmacyE2eDatabaseUrl();
  const target = new URL(connectionString);
  if (
    target.hostname !== '127.0.0.1' ||
    new URL(process.env.DATABASE_URL ?? connectionString).href !== target.href ||
    target.pathname !== '/pharmacy_journey22_e2e'
  ) {
    throw new Error('Journey 22 needs its dedicated loopback database (pharmacy_journey22_e2e).');
  }
  const key = process.env.PLATFORM_ENCRYPTION_KEY ?? '';
  if (!/^[\da-f]{64}$/i.test(key)) {
    throw new Error(
      'Set the same disposable 32-byte hex PLATFORM_ENCRYPTION_KEY for the app and runner.'
    );
  }

  const slug = `pharmacy-j22-${randomUUID().slice(0, 12)}`;
  const organizationId = `org_${slug}`;
  const roleId = `${slug}-finance`;
  const adminRoleId = `${slug}-finance-admin`;
  const admin = { id: `${slug}-admin`, email: `admin@${slug}.invalid` };
  const maker = { id: `${slug}-maker`, email: `maker@${slug}.invalid` };
  const payer = { id: `${slug}-payer`, email: `payer@${slug}.invalid` };
  const branches = [
    { id: `${slug}-north`, code: 'NORTH', name: 'North Test Branch', units: 30 },
    { id: `${slug}-south`, code: 'SOUTH', name: 'South Test Branch', units: 70 },
  ] as const;
  const [north, south] = branches;

  async function transaction<T>(readOnly: boolean, run: (db: pg.Client) => Promise<T>) {
    const db = new pg.Client({ connectionString });
    await db.connect();
    try {
      await db.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      await db.query(`SELECT set_config('app.current_organization_id', $1, true)`, [
        organizationId,
      ]);
      const result = await run(db);
      await db.query('COMMIT');
      return result;
    } finally {
      await db.end();
    }
  }

  const passwordHash = await bcrypt.hash(password, 10);
  await transaction(false, async (db) => {
    const { rows } = await db.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    if (rows.length !== 1 || rows[0].rolsuper || rows[0].rolbypassrls) {
      throw new Error('Journey 22 must use a restricted runtime role.');
    }
    // Use the same RLS session scopes as the app. Platform scope is only for provisioning.
    await db.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
    await db.query(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status,
          currency, timezone, "seatLimit", "activatedAt", "updatedAt")
       VALUES ($1, $2, 'Journey 22 Synthetic Pharmacy', 'Journey 22 Synthetic Pharmacy',
          'PHARMACY', 'ACTIVE', 'PKR', 'UTC', 3, now(), now())`,
      [organizationId, slug]
    );
    for (const entitlement of PHARMACY_MODULES.filter(({ key }) =>
      ['pharmacy-core', 'pharmacy-finance'].includes(key)
    )) {
      await db.query(
        `INSERT INTO platform_modules (id, key, name, category, band, vertical, "routePrefix", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, 'PHARMACY', $6, now()) ON CONFLICT (key) DO NOTHING`,
        [
          `j22-${entitlement.key}`,
          entitlement.key,
          entitlement.name,
          entitlement.category,
          entitlement.mandatory ? 'VERTICAL_CORE' : 'VERTICAL_OPTIONAL',
          entitlement.routePrefix,
        ]
      );
      await db.query(
        `INSERT INTO organization_modules (id, "organizationId", "moduleId", "updatedAt")
         SELECT $1, $2, id, now() FROM platform_modules WHERE key = $3`,
        [`${slug}-${entitlement.key}`, organizationId, entitlement.key]
      );
    }
    await db.query(`SELECT set_config('app.is_platform_admin', 'false', true)`);
    await db.query(
      `INSERT INTO organization_departments (id, "organizationId", key, name, "updatedAt")
       VALUES ($1, $2, 'finance', 'Finance', now())`,
      [`${slug}-department`, organizationId]
    );
    // Give ordinary finance staff the same accounting grants as the administrator,
    // without the separate permission to approve their own supplier payments.
    for (const [id, key, name, capabilities] of [
      [roleId, 'finance', 'Finance', ['finance:read', 'finance:manage']],
      [
        adminRoleId,
        'finance_admin',
        'Finance administrator',
        ['finance:read', 'finance:manage', 'admin:access'],
      ],
    ] as const) {
      await db.query(
        `INSERT INTO organization_roles (id, "organizationId", key, name, "updatedAt")
         VALUES ($1, $2, $3, $4, now())`,
        [id, organizationId, key, name]
      );
      for (const capability of capabilities) {
        await db.query(
          `INSERT INTO organization_role_permissions (id, "organizationId", "organizationRoleId", capability)
           VALUES ($1, $2, $3, $4)`,
          [`${id}-${capability}`, organizationId, id, capability]
        );
      }
    }
    for (const [actor, name, role, organizationRole] of [
      [maker, 'Test Finance Maker', 'EMPLOYEE', roleId],
      [payer, 'Test Finance Payer', 'EMPLOYEE', roleId],
      [admin, 'Test Finance Administrator', 'ADMIN', adminRoleId],
    ] as const) {
      await db.query(
        `INSERT INTO users (id, "organizationId", "organizationRoleId", name, email, password,
            role, department, title, "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'finance', 'Finance', now())`,
        [actor.id, organizationId, organizationRole, name, actor.email, passwordHash, role]
      );
      // The tenant's default approval-authenticator requirement stays on.
      await db.query(
        `INSERT INTO approval_authenticators (id, "organizationId", "userId", "encryptedSecret", "enabledAt", "updatedAt")
         VALUES ($1, $2, $3, $4, now(), now())`,
        [`${actor.id}-auth`, organizationId, actor.id, enrolledSecret(Buffer.from(key, 'hex'))]
      );
    }
    const medicine = `${slug}-medicine`;
    const presentation = `${slug}-presentation`;
    const pack = `${slug}-pack`;
    const batch = `${slug}-batch`;
    await db.query(
      `INSERT INTO pharmacy_medicines (id, "organizationId", "productName", "productFamily", "updatedAt")
       VALUES ($1, $2, 'Journey 22 Test Tablets', 'PHARMACEUTICAL', now())`,
      [medicine, organizationId]
    );
    await db.query(
      `INSERT INTO pharmacy_presentations (id, "organizationId", "medicineId", presentation, "updatedAt")
       VALUES ($1, $2, $3, 'Test tablet', now())`,
      [presentation, organizationId, medicine]
    );
    await db.query(
      `INSERT INTO pharmacy_pack_levels (id, "organizationId", "presentationId", "versionGroupId",
          version, level, "unitsPerParent", "effectiveFrom")
       VALUES ($1, $2, $3, $1, 1, 'BOX', 10, now() - interval '1 day')`,
      [pack, organizationId, presentation]
    );
    await db.query(
      `INSERT INTO pharmacy_manufacturing_batches (id, "organizationId", "medicineId", "batchNumber",
          "expiresAt", "updatedAt") VALUES ($1, $2, $3, 'J22-SEED', now() + interval '2 years', now())`,
      [batch, organizationId, medicine]
    );
    for (const branch of branches) {
      const location = `${branch.id}-shelf`;
      const lot = `${branch.id}-lot`;
      await db.query(
        `INSERT INTO pharmacy_branches (id, "organizationId", code, name, "addressLine", city,
            "provinceCode", "updatedAt") VALUES ($1, $2, $3, $4, '1 Test Road', 'Lahore', 'PB', now())`,
        [branch.id, organizationId, branch.code, branch.name]
      );
      for (const actor of [maker, payer, admin]) {
        await db.query(
          `INSERT INTO pharmacy_branch_assignments (id, "organizationId", "branchId", "userId", "updatedAt")
           VALUES ($1, $2, $3, $4, now())`,
          [`${branch.id}-${actor.id}`, organizationId, branch.id, actor.id]
        );
      }
      await db.query(
        `INSERT INTO pharmacy_stock_locations (id, "organizationId", "branchId", code, name, kind, "updatedAt")
         VALUES ($1, $2, $3, 'SHELF', 'Test shelf', 'STORE', now())`,
        [location, organizationId, branch.id]
      );
      await db.query(
        `INSERT INTO pharmacy_inventory_lots (id, "organizationId", "branchId", "manufacturingBatchId",
            "packLevelId", "unitsPerPack", "supplierName", "supplierInvoiceRef", "unitCostMinor",
            "printedMrpMinor", "receivedAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, 10, 'Synthetic opening stock', $6, 80, 100, now(), now())`,
        [lot, organizationId, branch.id, batch, pack, branch.code]
      );
      await db.query(
        `INSERT INTO pharmacy_stock_movements (id, "organizationId", "branchId", "inventoryLotId",
            "stockLocationId", kind, disposition, "quantityUnits", "sealedPackDelta", "actorId", "idempotencyKey")
         VALUES ($1, $2, $3, $4, $5, 'OPENING', 'AVAILABLE', $6, $7, $8, $1)`,
        [
          `${lot}-opening`,
          organizationId,
          branch.id,
          lot,
          location,
          branch.units,
          branch.units / 10,
          maker.id,
        ]
      );
    }
  });

  return {
    slug,
    admin,
    maker,
    payer,
    north,
    south,
    read: <T>(run: (db: pg.Client) => Promise<T>) => transaction(true, run),
    async stock() {
      return transaction(true, async (db) => ({
        balances: (
          await db.query(
            `SELECT "branchId", disposition, "onHandUnits", "sealedPacks", "looseUnits"
           FROM pharmacy_stock_balances WHERE "organizationId" = $1 ORDER BY "branchId"`,
            [organizationId]
          )
        ).rows,
        movements: (
          await db.query(
            `SELECT "branchId", kind, "quantityUnits" FROM pharmacy_stock_movements
           WHERE "organizationId" = $1 ORDER BY "branchId", id`,
            [organizationId]
          )
        ).rows,
      }));
    },
    organizationId,
  };
}
