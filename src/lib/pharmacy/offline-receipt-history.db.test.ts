// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { expect, it } from 'vitest';

it('keeps the FIFO command documentation on the command model', () => {
  const schema = readFileSync('prisma/schema.prisma', 'utf8');
  expect(schema).toMatch(
    /^\/\/\/ OFF-01 — one entry of the append-only offline command log[^\n]*\n(?:\/\/\/[^\n]*\n)*model PharmacyOfflineCommand \{/m
  );
});

it('protects receipt history without scanning or rewriting pre-feature commands', () => {
  const sql = readFileSync(
    'prisma/migrations/20261215140000_offline_receipt_reviews/migration.sql',
    'utf8'
  ).replace(/\s+/g, ' ');
  expect(sql).not.toMatch(/\bpharmacy_offline_commands\b|app\.is_platform_admin/i);
  expect(sql).toContain(
    'BEFORE UPDATE OR DELETE ON pharmacy_offline_receipt_events FOR EACH ROW EXECUTE FUNCTION pharmacy_offline_receipt_immutable()'
  );
  expect(sql).toContain(
    'BEFORE TRUNCATE ON pharmacy_offline_receipt_events FOR EACH STATEMENT EXECUTE FUNCTION pharmacy_offline_receipt_immutable()'
  );
  expect(sql).toMatch(
    /RAISE EXCEPTION 'offline receipt history is append-only' USING ERRCODE\s*=\s*'55000'/
  );
});

const url = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;

it.runIf(url)(
  'limits offline refusals to their organization and branch and preserves the original evidence',
  async () => {
    const client = new Client({ connectionString: url });
    const org = randomUUID();
    const branch = randomUUID();
    const device = randomUUID();
    const event = randomUUID();
    const setScope = (organization: string, location: string) =>
      client.query(
        "SELECT set_config('app.current_organization_id',$1,true),set_config('app.current_branch_id',$2,true)",
        [organization, location]
      );
    const listed = async () => {
      const result = await client.query(
        'SELECT reason, evidence FROM pharmacy_offline_receipt_events WHERE id=$1',
        [event]
      );
      return result.rows;
    };
    const insert = (id: string) =>
      client.query(
        `INSERT INTO pharmacy_offline_receipt_events
           (id,"organizationId","branchId","deviceId","commandKey",sequence,"receiptNumber",kind,reason,"commandHash",evidence)
         VALUES($1,$2,$3,$4,$1,1,10,'REFUSED','DAY_CLOSED','fixture','{}')`,
        [id, org, branch, device]
      );
    const original = [{ reason: 'DAY_CLOSED', evidence: {} }];

    await client.connect();
    try {
      await client.query('BEGIN');
      const role = await client.query(
        'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
      );
      expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
      await setScope(org, branch);
      await client.query(
        `INSERT INTO pharmacy_branches(id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt")
         VALUES($1,$2,$1,'Test branch','Fixture','Lahore','PB',now())`,
        [branch, org]
      );
      const limit = await client.query(
        'SELECT "offlineReconnectHours" AS hours FROM pharmacy_branches WHERE id=$1',
        [branch]
      );
      expect(limit.rows).toEqual([{ hours: 72 }]);
      await client.query('UPDATE pharmacy_branches SET "offlineReconnectHours"=4 WHERE id=$1', [
        branch,
      ]);
      await client.query('SAVEPOINT reconnect_limit');
      await expect(
        client.query('UPDATE pharmacy_branches SET "offlineReconnectHours"=73 WHERE id=$1', [
          branch,
        ])
      ).rejects.toMatchObject({ code: '23514' });
      await client.query('ROLLBACK TO SAVEPOINT reconnect_limit');
      await client.query('RELEASE SAVEPOINT reconnect_limit');
      await client.query(
        `INSERT INTO pharmacy_registered_devices(id,"organizationId","branchId",name,"deviceSecretHash","enrolledByActorId","updatedAt")
         VALUES($1,$2,$3,'Counter',encode(sha256(convert_to($1,'UTF8')),'hex'),'fixture',now())`,
        [device, org, branch]
      );
      await insert(event);
      expect(await listed()).toEqual(original);

      // Keep the device foreign key valid and change only the caller's scope.
      for (const [organization, location] of [
        [org, randomUUID()],
        [randomUUID(), branch],
        [org, ''],
        ['', branch],
        ['', ''],
      ] as const) {
        await setScope(organization, location);
        expect(await listed()).toEqual([]);
        await client.query('SAVEPOINT forbidden_insert');
        await expect(insert(randomUUID())).rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK TO SAVEPOINT forbidden_insert');
        await client.query('RELEASE SAVEPOINT forbidden_insert');
      }

      await setScope(org, branch);
      // With only SELECT and INSERT policies, RLS hides rows before row triggers fire.
      // A runtime role lacking the table privilege is denied even earlier.
      for (const statement of [
        "UPDATE pharmacy_offline_receipt_events SET reason='replacement' WHERE id=$1",
        'DELETE FROM pharmacy_offline_receipt_events WHERE id=$1',
      ]) {
        await client.query('SAVEPOINT immutable_history');
        try {
          const result = await client.query(statement, [event]);
          expect(result.rowCount).toBe(0);
        } catch (error) {
          expect(error).toMatchObject({ code: '42501' });
          await client.query('ROLLBACK TO SAVEPOINT immutable_history');
        }
        await client.query('RELEASE SAVEPOINT immutable_history');
        expect(await listed()).toEqual(original);
      }

      await client.query('SAVEPOINT forbidden_truncate');
      await expect(client.query('TRUNCATE pharmacy_offline_receipt_events')).rejects.toMatchObject({
        code: '42501',
      });
      await client.query('ROLLBACK TO SAVEPOINT forbidden_truncate');
      await client.query('RELEASE SAVEPOINT forbidden_truncate');
      expect(await listed()).toEqual(original);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  }
);
