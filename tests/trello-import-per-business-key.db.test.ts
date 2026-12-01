import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { describe, it, vi } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';
import type { TRPCContext } from '@/server/trpc';

process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? '';
const runtimeUrl = process.env.TEST_DATABASE_URL ?? '';
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;
// Only unrelated automatic request logging is suppressed.
vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

/** The same synthetic export, with or without a Trello board id. */
function trelloExport(boardId: string | undefined) {
  return {
    name: 'Shared Launch Board',
    desc: '',
    ...(boardId ? { id: boardId } : {}),
    lists: [{ id: 'list-1', name: 'To do', pos: 1, closed: false }],
    cards: [{ id: 'card-1', name: 'First card', desc: '', idList: 'list-1', pos: 1 }],
    labels: [],
    members: [],
    checklists: [],
    actions: [],
  };
}

(ownerUrl && runtimeUrl ? describe : describe.skip)(
  'P42 Trello import keys are per business, under restricted PostgreSQL runtime',
  () => {
    it('lets two businesses import the same export and refuses a repeat only inside one business', async () => {
      assertDisposableRlsDatabase(ownerUrl);
      assertDisposableRlsDatabase(runtimeUrl);
      const { appRouter } = await import('@/server/routers/_app');
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');

      const c = new pg.Client({ connectionString: ownerUrl });
      await c.connect();
      const prefix = 'p42_' + randomUUID().slice(0, 8);
      const id = (x: string) => prefix + '_' + x;
      const orgs = ['alpha', 'beta'];
      try {
        await c.query("SELECT set_config('app.is_platform_admin','true',false)");
        for (const org of orgs) {
          await c.query(
            `INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode","createdAt","updatedAt") VALUES ($1,$1,$1,$1,'ACTIVE','SHARED',now(),now())`,
            [id(org)]
          );
          await c.query(
            `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'Projects','Projects',now())`,
            [id('dep_' + org), id(org)]
          );
          await c.query(
            `INSERT INTO users (id,"organizationId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,$3,$1,'Projects','Staff','ADMIN','ACTIVE',now())`,
            [id('admin_' + org), id(org), `Admin ${org}`]
          );
          await c.query(
            `INSERT INTO users (id,"organizationId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,$3,$1,'Projects','Staff','EMPLOYEE','ACTIVE',now())`,
            [id('member_' + org), id(org), `Member ${org}`]
          );
        }
        function caller(org: string, who = 'admin') {
          const userId = id(who + '_' + org);
          return appRouter.createCaller({
            db: createTenantDb(id(org), userId),
            entitlements: {
              organizationId: id(org),
              enabledModules: ['projects'],
              activeSeats: 1,
              seatLimit: 10,
              modules: [],
              limits: {},
            },
            session: {
              expires: 'later',
              user: {
                id: userId,
                organizationId: id(org),
                role: who === 'admin' ? 'ADMIN' : 'EMPLOYEE',
                status: 'ACTIVE',
              },
            },
            organization: null,
            support: null,
            requestMeta: { ip: null, userAgent: null },
            audit: { detail: {} },
          } as unknown as TRPCContext);
        }
        const runtime = createTenantDb(id('alpha'), id('admin_alpha'));
        const flags = await runtime.$queryRawUnsafe<{ rolsuper: boolean; rolbypassrls: boolean }[]>(
          'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user'
        );
        assert.deepEqual(flags, [{ rolsuper: false, rolbypassrls: false }]);

        // Both the Trello id and the content-hash key (an export without an id) are per business.
        for (const boardId of ['trello-' + prefix, undefined]) {
          const importInto = (org: string, project: string) =>
            caller(org).trelloImport.importBoard({
              trelloJson: trelloExport(boardId),
              newProjectName: project,
              memberMapping: {},
            });
          const alpha = await importInto('alpha', 'Alpha private project ' + (boardId ?? 'hash'));
          const beta = await importInto('beta', 'Beta private project ' + (boardId ?? 'hash'));
          assert.notEqual(alpha.boardId, beta.boardId);

          // A repeat inside alpha is refused, naming only alpha's own project and board.
          let refusal: unknown;
          try {
            await importInto('alpha', 'Alpha second try');
          } catch (error) {
            refusal = error;
          }
          assert.ok(refusal instanceof Error);
          assert.equal((refusal as Error & { code?: string }).code, 'CONFLICT');
          const message = refusal.message;
          assert.match(message, new RegExp('Alpha private project ' + (boardId ?? 'hash')));
          assert.doesNotMatch(message, /Beta/);
          // A colleague in alpha who is not on that project learns only that it exists.
          let hidden: unknown;
          try {
            await caller('alpha', 'member').trelloImport.importBoard({
              trelloJson: trelloExport(boardId),
              newProjectName: 'Alpha member project',
              memberMapping: {},
            });
          } catch (error) {
            hidden = error;
          }
          assert.equal((hidden as { code?: string } | undefined)?.code, 'CONFLICT');
          assert.doesNotMatch((hidden as Error).message, /Alpha private project|Shared Launch/);
          // The refused attempts left no second project behind.
          const alphaProjects = await createTenantDb(id('alpha'), id('admin_alpha')).project.count({
            where: { name: { in: ['Alpha second try', 'Alpha member project'] } },
          });
          assert.equal(alphaProjects, 0);
        }
      } finally {
        await c.query('DELETE FROM projects WHERE "organizationId" = ANY($1)', [orgs.map(id)]);
        await c.query('DELETE FROM users WHERE "organizationId" = ANY($1)', [orgs.map(id)]);
        await c.query('DELETE FROM organization_departments WHERE "organizationId" = ANY($1)', [
          orgs.map(id),
        ]);
        await c.query('DELETE FROM organizations WHERE id = ANY($1)', [orgs.map(id)]);
        await c.end();
      }
    }, 60_000);
  }
);
