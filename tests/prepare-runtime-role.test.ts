import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  OWNER_SIMILARITY_GRANT,
  prepareRuntimeRole,
  type RuntimeRoleClient,
} from '../prisma/prepare-runtime-role';

type Role = {
  rolcanlogin: boolean;
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolinherit: boolean;
};
const correctRole: Role = {
  rolcanlogin: true,
  rolsuper: false,
  rolbypassrls: false,
  rolcreatedb: false,
  rolcreaterole: false,
  rolinherit: false,
};

const callable = { schema_usage: true, executable: true, nonpublic_execute: true };
const publicOnly = { ...callable, nonpublic_execute: false };
const unavailable = { ...publicOnly, executable: false };

function clientWithRoles(
  roles: Array<Role | undefined>,
  errors: { attributes?: unknown; password?: unknown; similarity?: unknown; owner?: unknown } = {},
  access: Array<typeof callable | null> = [unavailable, callable]
) {
  const queries: Array<{ sql: string; values?: unknown[] }> = [];
  const client: RuntimeRoleClient = {
    async query<Row>(sql: string, values?: unknown[]) {
      queries.push({ sql, values });
      if (sql.includes('SELECT rolcanlogin'))
        return { rows: [roles.shift()].filter(Boolean) as Row[] };
      if (sql.startsWith('ALTER ROLE') && sql.includes('PASSWORD') && errors.password)
        throw errors.password;
      if (sql.startsWith('ALTER ROLE') && !sql.includes('PASSWORD') && errors.attributes)
        throw errors.attributes;
      if (sql.startsWith('GRANT EXECUTE ON FUNCTION public.similarity_op') && errors.similarity)
        throw errors.similarity;
      if (sql === OWNER_SIMILARITY_GRANT && errors.owner) throw errors.owner;
      if (sql.includes('has_function_privilege'))
        return { rows: [access.shift()].filter(Boolean) as Row[] };
      if (sql.startsWith("SELECT format('ALTER ROLE"))
        return { rows: [{ sql: "ALTER ROLE devfathom_app PASSWORD 'redacted'" }] as Row[] };
      return { rows: [] };
    },
  };
  return { client, queries };
}
const logger = () => ({ log: vi.fn(), warn: vi.fn() });

describe('runtime role preparation', () => {
  it('quotes the configured database name as a single SQL identifier', async () => {
    const { client, queries } = clientWithRoles([correctRole, correctRole]);
    await prepareRuntimeRole(client, undefined, 'tenant " staging', logger());
    expect(queries.map(({ sql }) => sql)).toContain(
      'GRANT CONNECT ON DATABASE "tenant "" staging" TO devfathom_app'
    );
  });

  it('creates a fresh restricted role, sets supplied password, and grants access', async () => {
    const { client, queries } = clientWithRoles([undefined, correctRole, correctRole]);
    const output = logger();
    await prepareRuntimeRole(client, 'secret-value', 'devfathom', output);
    expect(queries.map(({ sql }) => sql)).toContain(
      'CREATE ROLE devfathom_app LOGIN NOCREATEDB NOCREATEROLE NOINHERIT'
    );
    expect(queries.some(({ sql }) => sql.startsWith('ALTER ROLE devfathom_app LOGIN'))).toBe(false);
    expect(queries.find(({ sql }) => sql.startsWith("SELECT format('ALTER ROLE"))?.values).toEqual([
      'secret-value',
    ]);
    expect(queries.map(({ sql }) => sql)).toContain(
      'GRANT EXECUTE ON FUNCTION public.similarity_op(text,text) TO devfathom_app'
    );
    expect(queries.filter(({ sql }) => /^(GRANT|ALTER DEFAULT PRIVILEGES)/.test(sql))).toHaveLength(
      7
    );
    expect([...output.log.mock.calls, ...output.warn.mock.calls].flat().join('\n')).not.toContain(
      'secret-value'
    );
  });

  it('skips changes when existing posture is correct', async () => {
    const { client, queries } = clientWithRoles([correctRole, correctRole]);
    const output = logger();
    await prepareRuntimeRole(client, undefined, 'devfathom', output);
    expect(queries.some(({ sql }) => /^(CREATE|ALTER) ROLE/.test(sql))).toBe(false);
    expect(output.log).toHaveBeenCalledWith('attributes: skipped (already correct)');
    expect(output.log).toHaveBeenCalledWith('password: skipped (APP_DATABASE_URL has no password)');
  });

  it('runs every grant when an existing correct role password alter is denied', async () => {
    const secret = 'staging-secret-value';
    const denied = Object.assign(new Error('permission denied'), { code: '42501' });
    const { client, queries } = clientWithRoles([correctRole, correctRole], { password: denied });
    const output = logger();

    await prepareRuntimeRole(client, secret, 'devfathom', output);

    expect(queries.filter(({ sql }) => /^(GRANT|ALTER DEFAULT PRIVILEGES)/.test(sql))).toHaveLength(
      7
    );
    expect(output.warn).toHaveBeenCalledWith(
      'password: skipped (permission denied; final posture verified)'
    );
    expect([...output.log.mock.calls, ...output.warn.mock.calls].flat().join('\n')).not.toContain(
      secret
    );
  });

  it('continues grants after denied alter when final posture is correct', async () => {
    const incorrect = { ...correctRole, rolcanlogin: false };
    const denied = Object.assign(new Error('permission denied'), { code: '42501' });
    const { client, queries } = clientWithRoles([incorrect, correctRole], { attributes: denied });
    const output = logger();
    await prepareRuntimeRole(client, undefined, 'devfathom', output);
    expect(queries.findIndex(({ sql }) => sql.startsWith('GRANT CONNECT'))).toBeGreaterThan(
      queries.findIndex(({ sql }) => sql.startsWith('ALTER ROLE'))
    );
    expect(output.warn).toHaveBeenCalledWith(
      'attributes: skipped (permission denied; final posture verified)'
    );
  });

  it('fails after grants when denied alter leaves posture wrong', async () => {
    const incorrect = { ...correctRole, rolcanlogin: false };
    const denied = Object.assign(new Error('permission denied'), { code: '42501' });
    const { client, queries } = clientWithRoles([incorrect, incorrect], { attributes: denied });
    await expect(prepareRuntimeRole(client, undefined, 'devfathom', logger())).rejects.toThrow(
      'devfathom_app does not have the required restricted role attributes.'
    );
    expect(queries.some(({ sql }) => sql.startsWith('GRANT CONNECT'))).toBe(true);
  });

  it('never mutates privileged attributes', async () => {
    const privileged = { ...correctRole, rolsuper: true, rolbypassrls: true };
    const { client, queries } = clientWithRoles([privileged, privileged]);
    await expect(prepareRuntimeRole(client, undefined, 'devfathom', logger())).rejects.toThrow();
    expect(queries.filter(({ sql }) => /^(CREATE|ALTER) ROLE/.test(sql))).toEqual([]);
  });

  describe('medicine search similarity operator', () => {
    const denied = () =>
      Object.assign(new Error('permission denied for function similarity_op'), { code: '42501' });

    const verified = 'medicine search similarity operator: verified non-PUBLIC access';
    const functionGrant = 'GRANT EXECUTE ON FUNCTION public.similarity_op(text,text)';

    it('verifies schema and effective non-public access after a successful grant', async () => {
      const { client, queries } = clientWithRoles([correctRole, correctRole]);
      const open = vi.fn(async () => clientWithRoles([]).client);
      const output = logger();
      await prepareRuntimeRole(client, undefined, 'devfathom', output, open);
      const grant = queries.findIndex(({ sql }) => sql.startsWith(functionGrant));
      expect(grant).toBeGreaterThan(0);
      const check = queries[grant + 1]!.sql;
      expect(check).toContain("to_regprocedure('public.similarity_op(text,text)')");
      expect(check).toContain("ext.extname = 'pg_trgm'");
      expect(check).toContain("has_schema_privilege('devfathom_app', fn.pronamespace, 'USAGE')");
      expect(check).toContain("has_function_privilege('devfathom_app', fn.oid, 'EXECUTE')");
      expect(check).toContain('acl.grantee <> 0');
      expect(check).toContain("pg_has_role('devfathom_app', acl.grantee, 'USAGE')");
      expect(open).not.toHaveBeenCalled();
      expect(output.log).toHaveBeenCalledWith(verified);
    });

    it.each([
      { after: unavailable, reason: 'cannot execute' },
      { after: publicOnly, reason: 'relies on PUBLIC EXECUTE' },
      { after: { ...callable, schema_usage: false }, reason: 'lacks USAGE on schema public' },
    ])('rejects a resolved grant when the runtime role $reason', async ({ after, reason }) => {
      const { client } = clientWithRoles([correctRole, correctRole], {}, [callable, after]);
      const output = logger();
      await expect(prepareRuntimeRole(client, undefined, 'devfathom', output)).rejects.toThrow(
        reason
      );
      expect(output.log).not.toHaveBeenCalledWith(expect.stringContaining('medicine search'));
    });

    it.each([
      { when: 'before the grant', access: [null], attempted: false },
      { when: 'before owner fallback', access: [unavailable, null], attempted: true },
    ])('refuses a same-name non-member $when', async ({ access, attempted }) => {
      const { client, queries } = clientWithRoles([correctRole, correctRole], {}, access);
      const open = vi.fn(async () => clientWithRoles([]).client);
      await expect(
        prepareRuntimeRole(client, undefined, 'devfathom', logger(), open)
      ).rejects.toThrow('Expected public.similarity_op(text,text) to be a member of pg_trgm.');
      expect(queries.some(({ sql }) => sql.startsWith(functionGrant))).toBe(attempted);
      expect(open).not.toHaveBeenCalled();
    });

    it.each([
      { path: 'permission denied', error: denied(), after: unavailable },
      { path: 'warning only', error: undefined, after: unavailable },
      { path: 'PUBLIC only', error: undefined, after: publicOnly },
    ])('rechecks access after the owner fallback for $path', async ({ error, after }) => {
      const { client } = clientWithRoles([correctRole, correctRole], { similarity: error }, [
        unavailable,
        after,
        callable,
      ]);
      const admin = clientWithRoles([]);
      const open = vi.fn(async () => admin.client);
      const output = logger();
      await prepareRuntimeRole(client, undefined, 'devfathom', output, open);
      expect(open).toHaveBeenCalledOnce();
      expect(admin.queries.map(({ sql }) => sql)).toEqual([
        'BEGIN',
        OWNER_SIMILARITY_GRANT,
        'COMMIT',
      ]);
      expect(OWNER_SIMILARITY_GRANT).toContain("dep.deptype = 'e'");
      expect(OWNER_SIMILARITY_GRANT).toContain("ext.extname = 'pg_trgm'");
      expect(OWNER_SIMILARITY_GRANT).toContain('SET LOCAL ROLE');
      expect(OWNER_SIMILARITY_GRANT).toContain(
        'GRANT EXECUTE ON FUNCTION public.similarity_op(text,text) TO devfathom_app'
      );
      expect(output.log).toHaveBeenCalledWith(verified + ' after owner fallback');
    });

    it('rolls back if the owner connection cannot confirm extension membership', async () => {
      const { client } = clientWithRoles([correctRole, correctRole], {}, [unavailable, publicOnly]);
      const admin = clientWithRoles([], { owner: new Error('member missing') });
      const output = logger();
      await expect(
        prepareRuntimeRole(client, undefined, 'devfathom', output, async () => admin.client)
      ).rejects.toThrow('member missing');
      expect(admin.queries.map(({ sql }) => sql)).toEqual([
        'BEGIN',
        OWNER_SIMILARITY_GRANT,
        'ROLLBACK',
      ]);
      expect(output.log).not.toHaveBeenCalledWith(expect.stringContaining('medicine search'));
    });

    it('fails with guidance when the runtime role still cannot execute it', async () => {
      const { client } = clientWithRoles([correctRole, correctRole], { similarity: denied() }, [
        unavailable,
        unavailable,
      ]);
      await expect(prepareRuntimeRole(client, undefined, 'devfathom', logger())).rejects.toThrow(
        'devfathom_app cannot execute public.similarity_op(text,text)'
      );
    });

    it.each([
      {
        after: unavailable,
        reason: 'devfathom_app cannot execute public.similarity_op(text,text)',
      },
      { after: publicOnly, reason: 'relies on PUBLIC EXECUTE' },
      { after: { ...callable, schema_usage: false }, reason: 'lacks USAGE on schema public' },
    ])('fails when the role still $reason after owner fallback', async ({ after, reason }) => {
      const { client } = clientWithRoles([correctRole, correctRole], { similarity: denied() }, [
        unavailable,
        unavailable,
        after,
      ]);
      const admin = clientWithRoles([]);
      const output = logger();
      await expect(
        prepareRuntimeRole(client, undefined, 'devfathom', output, async () => admin.client)
      ).rejects.toThrow(reason);
      expect(output.log).not.toHaveBeenCalledWith(expect.stringContaining('medicine search'));
    });

    it('accepts an existing grant made during extension preparation', async () => {
      const { client } = clientWithRoles([correctRole, correctRole], { similarity: denied() }, [
        callable,
        callable,
      ]);
      const output = logger();
      await prepareRuntimeRole(client, undefined, 'devfathom', output);
      expect(output.log).toHaveBeenCalledWith(verified);
    });

    it('skips the configured administrator when a denied grant leaves verified access intact', async () => {
      const { client } = clientWithRoles([correctRole, correctRole], { similarity: denied() }, [
        callable,
        callable,
      ]);
      const open = vi.fn(async () => {
        throw new Error('extension administrator unavailable');
      });
      const output = logger();
      await prepareRuntimeRole(client, undefined, 'devfathom', output, open);
      expect(open).not.toHaveBeenCalled();
      expect(output.log).toHaveBeenCalledWith(verified);
    });

    it('rethrows errors other than permission denied', async () => {
      const broken = Object.assign(new Error('function does not exist'), { code: '42883' });
      const { client } = clientWithRoles([correctRole, correctRole], { similarity: broken });
      await expect(prepareRuntimeRole(client, undefined, 'devfathom', logger())).rejects.toThrow(
        'function does not exist'
      );
    });

    it('extension preparation re-grants it to an existing runtime role as the owner', () => {
      const sql = readFileSync(join(process.cwd(), 'prisma', 'prepare-extensions.sql'), 'utf8');
      const revoke = sql.indexOf("EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC'");
      const grant = sql.indexOf(
        'GRANT EXECUTE ON FUNCTION public.similarity_op(text,text) TO devfathom_app;'
      );
      const resetRole = sql.indexOf("EXECUTE format('SET LOCAL ROLE %I', configured_role);");
      expect(revoke).toBeGreaterThan(-1);
      expect(grant).toBeGreaterThan(revoke);
      expect(grant).toBeLessThan(resetRole);
      expect(sql).toContain("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'devfathom_app'");
    });
  });
});
