import pg from 'pg';
import { fileURLToPath } from 'node:url';

const ROLE_NAME = 'devfathom_app';
type RoleAttributes = {
  rolcanlogin: boolean;
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolinherit: boolean;
};
type QueryResult<Row> = { rows: Row[] };
export type RuntimeRoleClient = {
  query<Row = never>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>;
};
type Logger = Pick<Console, 'log' | 'warn'>;
export type OpenExtensionAdmin = () => Promise<RuntimeRoleClient>;

const SIMILARITY_FUNCTION = 'public.similarity_op(text,text)';
const SIMILARITY_GRANT = `GRANT EXECUTE ON FUNCTION ${SIMILARITY_FUNCTION} TO ${ROLE_NAME}`;
// Resolve an actual extension member for both the migration and owner connections.
// A function with the expected name and signature alone is insufficient.
const SIMILARITY_MEMBER = `
    FROM pg_catalog.pg_proc AS fn
    JOIN pg_catalog.pg_depend AS dep
      ON dep.classid = 'pg_catalog.pg_proc'::regclass AND dep.objid = fn.oid
     AND dep.refclassid = 'pg_catalog.pg_extension'::regclass AND dep.deptype = 'e'
    JOIN pg_catalog.pg_extension AS ext ON ext.oid = dep.refobjid
   WHERE ext.extname = 'pg_trgm' AND fn.prokind = 'f'
     AND fn.oid = pg_catalog.to_regprocedure('${SIMILARITY_FUNCTION}')`;
const MISSING_MEMBER = `Expected ${SIMILARITY_FUNCTION} to be a member of pg_trgm.`;

// If the migrator lacks grant authority, the configured administrator can
// grant as the function owner, mirroring prepare-extensions.sql.
export const OWNER_SIMILARITY_GRANT = `DO $similarity_grant$
DECLARE
  owner_name name;
  configured_role_is_superuser boolean;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(fn.proowner)
    INTO owner_name
    ${SIMILARITY_MEMBER};
  IF NOT FOUND THEN
    RAISE EXCEPTION '${MISSING_MEMBER}';
  END IF;
  SELECT role.rolsuper
    INTO STRICT configured_role_is_superuser
    FROM pg_catalog.pg_roles AS role
   WHERE role.rolname = current_user;
  IF NOT configured_role_is_superuser AND owner_name <> current_user THEN
    IF NOT pg_catalog.pg_has_role(current_user, owner_name, 'SET') THEN
      RAISE EXCEPTION 'extension administrator % cannot SET ROLE to similarity_op owner %',
        current_user, owner_name USING ERRCODE = '42501';
    END IF;
    EXECUTE format('SET LOCAL ROLE %I', owner_name);
  END IF;
  ${SIMILARITY_GRANT};
END
$similarity_grant$`;

const ATTRIBUTE_QUERY = `
  SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolinherit
    FROM pg_roles
   WHERE rolname = '${ROLE_NAME}'
`;

function isPermissionDenied(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '42501';
}

function hasRequiredPosture(role: RoleAttributes | undefined): role is RoleAttributes {
  return Boolean(
    role?.rolcanlogin &&
    !role.rolsuper &&
    !role.rolbypassrls &&
    !role.rolcreatedb &&
    !role.rolcreaterole &&
    !role.rolinherit
  );
}

type SimilarityAccess = {
  schema_usage: boolean;
  executable: boolean;
  nonpublic_execute: boolean;
};

async function similarityAccess(client: RuntimeRoleClient) {
  // Effective EXECUTE alone can come entirely from PUBLIC. Check direct and
  // inherited grants separately, just as the read-only pg_trgm report does.
  const result = await client.query<SimilarityAccess>(`
    SELECT pg_catalog.has_schema_privilege('${ROLE_NAME}', fn.pronamespace, 'USAGE') AS schema_usage,
           pg_catalog.has_function_privilege('${ROLE_NAME}', fn.oid, 'EXECUTE') AS executable,
           EXISTS (
             SELECT FROM pg_catalog.aclexplode(
               coalesce(fn.proacl, pg_catalog.acldefault('f', fn.proowner))
             ) AS acl
             WHERE acl.privilege_type = 'EXECUTE'
               AND CASE WHEN acl.grantee <> 0
                        THEN pg_catalog.pg_has_role('${ROLE_NAME}', acl.grantee, 'USAGE')
                        ELSE false END
           ) AS nonpublic_execute
    ${SIMILARITY_MEMBER}`);
  const access = result.rows[0];
  if (!access) throw new Error(MISSING_MEMBER);
  if (access.schema_usage !== true)
    throw new Error(`${ROLE_NAME} lacks USAGE on schema public for ${SIMILARITY_FUNCTION}.`);
  return access;
}

async function grantSimilarity(
  client: RuntimeRoleClient,
  openExtensionAdmin: OpenExtensionAdmin | undefined,
  logger: Logger
): Promise<void> {
  await similarityAccess(client);
  try {
    await client.query(SIMILARITY_GRANT);
  } catch (error) {
    if (!isPermissionDenied(error)) throw error;
  }

  // A non-owner's GRANT can warn or fail even when an earlier grant still
  // covers the runtime role. Only open the administrator if access is missing.
  let access = await similarityAccess(client);
  let usedOwner = false;
  if (openExtensionAdmin && (!access.executable || !access.nonpublic_execute)) {
    const admin = await openExtensionAdmin();
    await admin.query('BEGIN');
    try {
      await admin.query(OWNER_SIMILARITY_GRANT);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    usedOwner = true;
    access = await similarityAccess(client);
  }
  if (access.executable !== true || access.nonpublic_execute !== true) {
    const reason =
      access.executable === true
        ? `${ROLE_NAME} relies on PUBLIC EXECUTE for ${SIMILARITY_FUNCTION}.`
        : `${ROLE_NAME} cannot execute ${SIMILARITY_FUNCTION}.`;
    throw new Error(
      reason +
        ' Set EXTENSION_ADMIN_DATABASE_URL, or rerun prisma/prepare-extensions.ts now that the role exists.'
    );
  }
  logger.log(
    'medicine search similarity operator: verified non-PUBLIC access' +
      (usedOwner ? ' after owner fallback' : '')
  );
}

async function readRole(client: RuntimeRoleClient): Promise<RoleAttributes | undefined> {
  return (await client.query<RoleAttributes>(ATTRIBUTE_QUERY)).rows[0];
}

export async function prepareRuntimeRole(
  client: RuntimeRoleClient,
  password: string | undefined,
  databaseName: string,
  logger: Logger = console,
  openExtensionAdmin?: OpenExtensionAdmin
): Promise<void> {
  let role = await readRole(client);
  if (!role) {
    await client.query(`CREATE ROLE ${ROLE_NAME} LOGIN NOCREATEDB NOCREATEROLE NOINHERIT`);
    logger.log('role: created');
    role = await readRole(client);
  } else logger.log('role: skipped (already exists)');

  const changes = [
    !role?.rolcanlogin && 'LOGIN',
    role?.rolcreatedb && 'NOCREATEDB',
    role?.rolcreaterole && 'NOCREATEROLE',
    role?.rolinherit && 'NOINHERIT',
  ].filter((change): change is string => Boolean(change));
  let attributeAlterPermissionDenied = false;
  if (changes.length) {
    try {
      await client.query(`ALTER ROLE ${ROLE_NAME} ${changes.join(' ')}`);
      logger.log(`attributes: altered (${changes.join(', ')})`);
    } catch (error) {
      if (!isPermissionDenied(error)) throw error;
      attributeAlterPermissionDenied = true;
    }
  } else logger.log('attributes: skipped (already correct)');

  let passwordAlterPermissionDenied = false;
  if (password !== undefined) {
    const passwordSql = await client.query<{ sql: string }>(
      `SELECT format('ALTER ROLE ${ROLE_NAME} PASSWORD %L', $1::text) AS sql`,
      [password]
    );
    try {
      await client.query(passwordSql.rows[0]!.sql);
      logger.log('password: altered');
    } catch (error) {
      if (!isPermissionDenied(error)) throw error;
      passwordAlterPermissionDenied = true;
    }
  } else logger.log('password: skipped (APP_DATABASE_URL has no password)');

  const grants = [
    [
      'database connect',
      `GRANT CONNECT ON DATABASE ${pg.escapeIdentifier(databaseName)} TO ${ROLE_NAME}`,
    ],
    ['schema usage', `GRANT USAGE ON SCHEMA public TO ${ROLE_NAME}`],
    [
      'existing tables',
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE_NAME}`,
    ],
    [
      'existing sequences',
      `GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${ROLE_NAME}`,
    ],
    [
      'future tables',
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${ROLE_NAME}`,
    ],
    [
      'future sequences',
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${ROLE_NAME}`,
    ],
  ] as const;
  for (const [step, sql] of grants) {
    await client.query(sql);
    logger.log(`${step}: granted`);
  }
  await grantSimilarity(client, openExtensionAdmin, logger);

  const finalRole = await readRole(client);
  if (!hasRequiredPosture(finalRole))
    throw new Error(`${ROLE_NAME} does not have the required restricted role attributes.`);
  if (attributeAlterPermissionDenied)
    logger.warn('attributes: skipped (permission denied; final posture verified)');
  if (passwordAlterPermissionDenied)
    logger.warn('password: skipped (permission denied; final posture verified)');
  logger.log('posture: skipped (verified correct)');
}

function required(name: 'DATABASE_URL' | 'APP_DATABASE_URL'): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

async function main() {
  const adminUrl = new URL(required('DATABASE_URL'));
  const appUrl = new URL(required('APP_DATABASE_URL'));
  if (decodeURIComponent(appUrl.username) !== ROLE_NAME)
    throw new Error(`APP_DATABASE_URL must authenticate as ${ROLE_NAME}.`);
  if (
    appUrl.hostname !== adminUrl.hostname ||
    appUrl.port !== adminUrl.port ||
    appUrl.pathname !== adminUrl.pathname
  )
    throw new Error('APP_DATABASE_URL must target the same server and database as DATABASE_URL.');
  const extensionAdminUrl = process.env.EXTENSION_ADMIN_DATABASE_URL || undefined;
  if (extensionAdminUrl) {
    const extensionUrl = new URL(extensionAdminUrl);
    if (
      extensionUrl.hostname !== adminUrl.hostname ||
      extensionUrl.port !== adminUrl.port ||
      extensionUrl.pathname !== adminUrl.pathname
    )
      throw new Error(
        'EXTENSION_ADMIN_DATABASE_URL must target the same server and database as DATABASE_URL.'
      );
  }
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  let extensionAdmin: pg.Client | undefined;
  const openExtensionAdmin = extensionAdminUrl
    ? async () => {
        extensionAdmin = new pg.Client({ connectionString: extensionAdminUrl });
        await extensionAdmin.connect();
        return extensionAdmin;
      }
    : undefined;
  try {
    await client.connect();
    const password = appUrl.password ? decodeURIComponent(appUrl.password) : undefined;
    const databaseName = decodeURIComponent(adminUrl.pathname.slice(1));
    await prepareRuntimeRole(client, password, databaseName, console, openExtensionAdmin);
  } finally {
    await extensionAdmin?.end();
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Runtime role preparation failed.');
    process.exitCode = 1;
  });
