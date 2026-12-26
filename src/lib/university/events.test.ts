// @vitest-environment node
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { universityTestDatabase } from '../../../tests/helpers/university-database';
import { integrationOffice } from './events';

const pg = universityTestDatabase();
const assign = integrationOffice.actions.find((action) => action.key === 'assign-connector')!;

beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE organizations(id text PRIMARY KEY);
    CREATE TABLE users("organizationId" text, id text, status text, PRIMARY KEY("organizationId", id));
    CREATE TABLE api_tokens("organizationId" text, id text PRIMARY KEY, "userId" text, scopes text[], "expiresAt" timestamptz);
    INSERT INTO organizations VALUES ('uni'), ('other');
    INSERT INTO users VALUES ('uni','staff','ACTIVE'), ('uni','former','INACTIVE'), ('other','staff','ACTIVE');
    INSERT INTO api_tokens VALUES
      ('uni','both','staff','{university:integrations:read,university:integrations:write}',NULL),
      ('uni','replacement','staff','{university:integrations:read,university:integrations:write}',NULL),
      ('uni','reader','staff','{university:integrations:read}',now()+interval '1 day'),
      ('uni','writer','staff','{university:integrations:write}',NULL),
      ('uni','wildcard','staff','{*}',NULL),
      ('uni','expired','staff','{university:integrations:read,university:integrations:write}',now()-interval '1 day'),
      ('uni','inactive','former','{university:integrations:read,university:integrations:write}',NULL),
      ('other','foreign','staff','{university:integrations:read,university:integrations:write}',NULL);
  `);
  await pg.exec(
    readFileSync('prisma/migrations/20270111000200_university_connectors/migration.sql', 'utf8')
  );
  await pg.exec(`
    CREATE ROLE connector_admin NOLOGIN NOSUPERUSER NOBYPASSRLS;
    GRANT SELECT ON users, api_tokens TO connector_admin;
    GRANT SELECT, INSERT, UPDATE ON university_connector_topics TO connector_admin;
  `);
}, 30000);
afterAll(() => pg.close());

describe('University connector assignment', () => {
  it.each([
    ['student.registered', 'replacement'],
    ['grade.draft', 'writer'],
    ['finance.posted', 'replacement'],
    ['bank.collection', 'writer'],
  ])('keeps the existing %s assignment when a replacement is unusable', async (kind, valid) => {
    await pg.transaction(async (tx) => {
      await tx.exec(
        "SET LOCAL ROLE connector_admin; SET LOCAL app.current_organization_id = 'uni'"
      );
      const db = {
        $executeRaw: async (parts: TemplateStringsArray, ...values: unknown[]) => {
          const sql = parts.reduce((s, part, i) => s + (i ? '$' + i : '') + part, '');
          return (await tx.query(sql, values)).affectedRows;
        },
      } as unknown as ScopedDb;
      const replace = (tokenId: string) =>
        assign.run(
          {
            db,
            organizationId: 'uni',
            userId: 'admin',
            roleKey: 'university-admin',
            admin: true,
          },
          { kind, tokenId }
        );
      const current = async () =>
        (
          await tx.query(
            "SELECT token_id FROM university_connector_topics WHERE organization_id='uni' AND kind=$1",
            [kind]
          )
        ).rows;
      await replace('both');
      const wrongScopes = valid === 'writer' ? ['reader'] : ['reader', 'writer'];
      for (const token of [
        ...wrongScopes,
        'expired',
        'inactive',
        'wildcard',
        'foreign',
        'missing',
      ]) {
        await expect(replace(token)).rejects.toThrow(/token/i);
        expect(await current()).toEqual([{ token_id: 'both' }]);
      }
      await replace(valid);
      expect(await current()).toEqual([{ token_id: valid }]);
    });
  });
});
