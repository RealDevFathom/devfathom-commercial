// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

const url = process.env.PHARMACY_DB_TEST_OWNER_URL;
const sql = readFileSync(
  'prisma/migrations/20261208005800_payment_policy_defaults/migration.sql',
  'utf8'
);

it.skipIf(!url)(
  'leaves legacy, new, and explicitly cleared supplier limits unset without rewriting rows, including on replay',
  async () => {
    assertDisposableRlsDatabase(url!);
    const db = new Client({ connectionString: url });
    const schema = 'payment_defaults_' + randomUUID().replaceAll('-', '');
    await db.connect();
    try {
      expect(
        (await db.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'))
          .rows
      ).toEqual([{ rolsuper: false, rolbypassrls: false }]);
      await db.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema};
      CREATE TABLE organizations (id text PRIMARY KEY, "supplierPaymentApprovalLimitMinor" integer, "pettyCashAllowanceMinor" integer DEFAULT 0);
      CREATE TEMP TABLE observed (size integer, exclusive boolean);
      INSERT INTO organizations (id) SELECT i::text FROM generate_series(1,1201) i;
      INSERT INTO organizations VALUES ('preset',413,20);
      INSERT INTO organizations VALUES ('cleared',712,25);
      UPDATE organizations SET "supplierPaymentApprovalLimitMinor"=NULL WHERE id='cleared';
      CREATE FUNCTION pg_temp.observe_batch() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO observed SELECT count(*), EXISTS(SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND relation=TG_RELID AND mode='AccessExclusiveLock' AND granted) FROM changed;
          RETURN NULL;
        END $$;
      CREATE TRIGGER observe_batch AFTER UPDATE ON organizations REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION pg_temp.observe_batch();`);
      const filenode = async () =>
        (await db.query("SELECT pg_relation_filenode('organizations'::regclass) AS id")).rows[0].id;
      const original = await filenode();
      await db.query(sql);
      await db.query("INSERT INTO organizations(id) VALUES ('new')");
      const amounts = async (id: string) =>
        (
          await db.query(
            'SELECT "supplierPaymentApprovalLimitMinor" AS lim, "pettyCashAllowanceMinor" AS allowance FROM organizations WHERE id=$1',
            [id]
          )
        ).rows[0];
      expect(await amounts('1')).toEqual({ lim: null, allowance: 0 });
      expect(await amounts('preset')).toEqual({ lim: 413, allowance: 20 });
      expect(await amounts('cleared')).toEqual({ lim: null, allowance: 25 });
      expect(await amounts('new')).toEqual({ lim: null, allowance: 500000 });
      expect((await db.query('SELECT * FROM observed')).rows).toEqual([]);
      expect(await filenode()).toBe(original);
      await db.query(
        `UPDATE organizations SET "supplierPaymentApprovalLimitMinor"=222 WHERE id='new';
         UPDATE organizations SET "supplierPaymentApprovalLimitMinor"=NULL WHERE id='new';
         TRUNCATE observed`
      );
      await db.query(sql);
      expect(await amounts('1')).toEqual({ lim: null, allowance: 0 });
      expect(await amounts('preset')).toEqual({ lim: 413, allowance: 20 });
      expect(await amounts('cleared')).toEqual({ lim: null, allowance: 25 });
      expect(await amounts('new')).toEqual({ lim: null, allowance: 500000 });
      expect((await db.query('SELECT * FROM observed')).rows).toEqual([]);
      expect(await filenode()).toBe(original);
    } finally {
      try {
        await db.query('ROLLBACK');
        await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await db.end();
      }
    }
  }
);
