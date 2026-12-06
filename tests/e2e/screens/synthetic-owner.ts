import type { Client } from 'pg';

/**
 * A synthetic Owner for one Pharmacy screen check, and the matching teardown.
 *
 * The seeded Administrator role is never renamed and no second `owner` role is added: the
 * Owner role is looked up on (organisation, key) and inserted only when the organisation has
 * none. The caller runs both functions inside its own tenant-scoped transaction (organisation
 * context set, never platform scope). Teardown is stateless, so a restarted worker still
 * removes exactly the rows this spec's fixed ids name and nothing another spec created.
 */
export type SyntheticOwner = {
  organizationId: string;
  /** Fixed id of the user this spec owns. */
  userId: string;
  email: string;
  name: string;
  /** Fixed id used only if the organisation has no `owner` role yet. */
  roleId: string;
  /** The seeded administrator whose password hash the synthetic owner shares. */
  sourceUserId: string;
  /** Capabilities copied from the seeded role onto the Owner role, with ids under `prefix`. */
  grants?: { sourceRoleId: string; prefix: string; capabilities: readonly string[] };
};

export async function seedSyntheticOwner(db: Client, owner: SyntheticOwner): Promise<void> {
  await db.query(
    `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt")
     SELECT $2,$1,'owner','Owner',true,now()
     WHERE NOT EXISTS (
       SELECT 1 FROM organization_roles WHERE "organizationId"=$1 AND key='owner')
     ON CONFLICT ("organizationId",key) DO NOTHING`,
    [owner.organizationId, owner.roleId]
  );
  if (owner.grants) {
    await db.query(
      `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect)
       SELECT $4 || grant_rule.capability, role."organizationId", role.id, grant_rule.capability, grant_rule.effect
       FROM organization_roles role JOIN organization_role_permissions grant_rule
         ON grant_rule."organizationId"=role."organizationId"
       WHERE role."organizationId"=$1 AND role.key='owner' AND role."isSystem"
         AND grant_rule."organizationRoleId"=$2 AND grant_rule.capability = ANY($3::text[])
       ON CONFLICT ("organizationRoleId",capability) DO NOTHING`,
      [
        owner.organizationId,
        owner.grants.sourceRoleId,
        [...owner.grants.capabilities],
        owner.grants.prefix,
      ]
    );
  }
  const created = await db.query(
    `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,password,role,department,title,"updatedAt")
     SELECT $1, r."organizationId", r.id, $2, $3, u.password, 'ADMIN', u.department, 'Owner', now()
     FROM organization_roles r JOIN users u ON u."organizationId"=r."organizationId"
     WHERE u.id=$4 AND r."organizationId"=$5 AND r.key='owner' AND r."isSystem"
     ON CONFLICT (id) DO UPDATE SET password=EXCLUDED.password`,
    [owner.userId, owner.name, owner.email, owner.sourceUserId, owner.organizationId]
  );
  if (created.rowCount !== 1) {
    throw new Error('Seed the disposable pharmacy counter workspace first.');
  }
}

/** Removes the synthetic user, its grants and (only when this spec added it) the Owner role. */
export async function removeSyntheticOwner(db: Client, owner: SyntheticOwner): Promise<void> {
  if (owner.grants) {
    await db.query(
      `DELETE FROM organization_role_permissions
       WHERE "organizationId"=$1 AND starts_with(id, $2)`,
      [owner.organizationId, owner.grants.prefix]
    );
  }
  await db.query(`DELETE FROM users WHERE id=$1 AND "organizationId"=$2`, [
    owner.userId,
    owner.organizationId,
  ]);
  await db.query(
    `DELETE FROM organization_roles r
     WHERE r.id=$2 AND r."organizationId"=$1 AND r.key='owner'
       AND NOT EXISTS (SELECT 1 FROM users u WHERE u."organizationRoleId"=r.id)
       AND NOT EXISTS (
         SELECT 1 FROM organization_role_permissions p WHERE p."organizationRoleId"=r.id)`,
    [owner.organizationId, owner.roleId]
  );
}
