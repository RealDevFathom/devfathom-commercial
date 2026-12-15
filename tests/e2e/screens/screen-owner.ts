import pg from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_ROLE_TEMPLATES } from '../../../src/lib/vertical-catalog';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import { removeSyntheticOwner, seedSyntheticOwner, type SyntheticOwner } from './synthetic-owner';

const loopback = ['127.0.0.1', 'localhost', '[::1]'];
const tenantHost = 'pharmacy-counter-e2e.localhost';

export function screenOrigin(baseURL: string | undefined, tenant = false) {
  const app = new URL(baseURL ?? '');
  if (app.protocol !== 'http:' || !(loopback.includes(app.hostname) || app.hostname === tenantHost))
    throw new Error('Pharmacy screen checks require a local browser target.');
  if (tenant) app.hostname = tenantHost;
  return app.origin;
}

type Fixture = (db: pg.Client) => Promise<void>;

// Grant only the requested capabilities from the existing seed or use the
// canonical Owner template. Never rename the administrator or change the cashier.
export function screenOwner(suite: string, grants: readonly string[] | 'template') {
  const prefix = 'permission_pharmacy_' + suite + '_';
  const owner: SyntheticOwner = {
    organizationId: PHARMACY_E2E.organizationId,
    userId: 'user_pharmacy_' + suite,
    roleId: 'role_pharmacy_' + suite,
    name: 'Synthetic Owner ' + suite,
    email: 'owner.' + suite + '@pharmacy-counter-e2e.devfathom.invalid',
    sourceUserId: PHARMACY_E2E.adminId,
    grants: {
      sourceRoleId: PHARMACY_E2E.roleId,
      prefix,
      capabilities: grants === 'template' ? [] : grants,
    },
  };

  async function transaction(work: Fixture) {
    if (process.env.STAGING_DEMO_SEED) throw new Error('Screen checks require a disposable seed.');
    const url = new URL(resolvePharmacyE2eDatabaseUrl());
    if (!loopback.includes(url.hostname) || url.search)
      throw new Error('Screen checks require a loopback test database without URL overrides.');
    const db = new pg.Client({ connectionString: url.href });
    await db.connect();
    try {
      const { rows } = await db.query(
        'SELECT 1 FROM pg_roles WHERE rolname = current_user AND NOT rolsuper AND NOT rolbypassrls'
      );
      if (rows.length !== 1) throw new Error('Use the restricted pharmacy E2E role.');
      await db.query('BEGIN');
      await db.query(
        "SELECT set_config('app.current_organization_id', $1, true), set_config('app.is_platform_admin', 'false', true)",
        [owner.organizationId]
      );
      await work(db);
      await db.query('COMMIT');
    } finally {
      await db.end();
    }
  }

  return {
    email: owner.email,
    async setup(baseURL: string | undefined, extra?: Fixture) {
      screenOrigin(baseURL);
      await transaction(async (db) => {
        await seedSyntheticOwner(db, owner);
        if (grants === 'template') {
          const role = PHARMACY_ROLE_TEMPLATES.find((template) => template.key === 'owner');
          if (!role) throw new Error('Missing pharmacy Owner template.');
          await db.query(
            `INSERT INTO organization_role_permissions
             (id,"organizationId","organizationRoleId",capability,effect)
             SELECT $1 || capability, "organizationId","organizationRoleId",capability,'ALLOW'
             FROM users CROSS JOIN unnest($2::text[]) AS grant_rule(capability)
             WHERE id=$3 AND "organizationId"=$4
             ON CONFLICT ("organizationRoleId",capability) DO NOTHING`,
            [prefix, role.capabilities, owner.userId, owner.organizationId]
          );
        }
        await extra?.(db);
      });
    },
    async teardown(extra?: Fixture) {
      await transaction(async (db) => {
        await extra?.(db);
        await removeSyntheticOwner(db, owner);
      });
    },
  };
}
