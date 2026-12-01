import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { Client } from 'pg';

export interface Transaction {
  query<T = Record<string, unknown>>(
    sql: string,
    values?: unknown[]
  ): Promise<{ rows: T[]; affectedRows?: number }>;
  exec(sql: string): Promise<unknown>;
}
interface Fixture extends Transaction {
  transaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** The runner owns a fresh local PG16 cluster. Only setup SQL uses its owner.
 * Each fixture grants its application role explicitly, just as in the PGlite suite. */
export function universityTestDatabase(): Fixture {
  const port = process.env.UNIVERSITY_PG16_FIXTURE_PORT;
  if (!port) return new PGlite();
  if (!/^\d+$/.test(port)) throw new Error('Invalid disposable PostgreSQL port.');
  const connection = {
    host: '127.0.0.1',
    port: Number(port),
    user: 'university_fixture_owner',
    password: 'fixture-only',
  };
  const database = 'university_test_' + randomUUID().replaceAll('-', '');
  const client = new Client({ ...connection, database });
  async function setup() {
    const admin = new Client({ ...connection, database: 'postgres' });
    await admin.connect();
    try {
      const { rows } = await admin.query('SHOW server_version_num');
      if (Math.floor(Number(rows[0].server_version_num) / 10000) !== 16)
        throw new Error('University role proofs require PostgreSQL 16.');
      await admin.query('CREATE DATABASE ' + database);
    } finally {
      await admin.end();
    }
    await client.connect();
  }
  const ready = setup();
  const tx: Transaction = {
    async query<T>(sql: string, values?: unknown[]) {
      await ready;
      const result = await client.query(sql, values);
      return { rows: result.rows as T[], affectedRows: result.rowCount ?? 0 };
    },
    async exec(sql) {
      await ready;
      await client.query(sql);
      if (/\bSET\s+(?:LOCAL\s+)?ROLE\s+/i.test(sql)) {
        const { rows } = await client.query(
          'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
        );
        if (rows[0].rolsuper || rows[0].rolbypassrls)
          throw new Error('Fixture must exercise the restricted runtime role.');
      }
    },
  };
  let pending = Promise.resolve();
  return {
    ...tx,
    transaction<T>(work: (tx: Transaction) => Promise<T>) {
      const result = pending.then(async () => {
        await tx.exec('BEGIN');
        try {
          const value = await work(tx);
          await tx.exec('COMMIT');
          return value;
        } catch (error) {
          await tx.exec('ROLLBACK');
          throw error;
        }
      });
      pending = result.then(
        () => {},
        () => {}
      );
      return result;
    },
    async close() {
      await ready;
      await pending;
      await client.end();
    },
  };
}
