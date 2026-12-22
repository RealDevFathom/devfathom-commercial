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
vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

(ownerUrl && runtimeUrl ? describe : describe.skip)(
  'X14 reversing a DRAP recall that is missing or belongs to another organisation',
  () => {
    it('returns NOT_FOUND, not an internal error', async () => {
      assertDisposableRlsDatabase(ownerUrl);
      assertDisposableRlsDatabase(runtimeUrl);
      const { pharmacyInventoryRouter } = await import('@/server/routers/pharmacy-inventory');
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      const c = new pg.Client({ connectionString: ownerUrl });
      await c.connect();
      try {
        const prefix = 'x14_' + randomUUID().slice(0, 8);
        const id = (x: string) => prefix + '_' + x;
        await c.query("SELECT set_config('app.is_platform_admin','true',false)");
        for (const org of ['a', 'b']) {
          await c.query(
            `INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode","createdAt","updatedAt") VALUES ($1,$1,$1,$1,'ACTIVE','SHARED',now(),now())`,
            [id(org)]
          );
          await c.query(
            `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'Pharmacy','Pharmacy',now())`,
            [id('dep_' + org), id(org)]
          );
          await c.query(
            `INSERT INTO users (id,"organizationId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,'Fixture',$1,'Pharmacy','Staff','EMPLOYEE','ACTIVE',now())`,
            [id('user_' + org), id(org)]
          );
        }
        await c.query(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,'pharmacy:safety','ALLOW','fixture',now())`,
          [id('perm'), id('a'), id('user_a')]
        );
        await c.query(
          `INSERT INTO pharmacy_medicines (id,"organizationId","productName","productFamily",saleable,"updatedAt") VALUES ($1,$2,'Fixture lotion','FRONT_SHOP',true,now())`,
          [id('med_b'), id('b')]
        );
        await c.query(
          `INSERT INTO pharmacy_recall_notices (id,"organizationId","medicineId",reference,reason,"createdById") VALUES ($1,$2,$3,'X14-B','fixture',$4)`,
          [id('notice_b'), id('b'), id('med_b'), id('user_b')]
        );
        const caller = pharmacyInventoryRouter.createCaller({
          db: createTenantDb(id('a'), id('user_a')),
          entitlements: {
            organizationId: id('a'),
            enabledModules: ['pharmacy-core'],
            activeSeats: 1,
            seatLimit: 10,
            modules: [],
            limits: {},
          },
          session: {
            expires: 'later',
            user: {
              id: id('user_a'),
              organizationId: id('a'),
              role: 'EMPLOYEE',
              status: 'ACTIVE',
            },
          },
          organization: null,
          support: null,
          requestMeta: { ip: null, userAgent: null },
          audit: { detail: {} },
        } as unknown as TRPCContext);
        for (const recallNoticeId of [id('missing'), id('notice_b')]) {
          await assert.rejects(
            caller.reverseDrapRecall({ recallNoticeId, reason: 'Regulatory clearance' }),
            (error: unknown) =>
              Boolean(
                error && typeof error === 'object' && 'code' in error && error.code === 'NOT_FOUND'
              )
          );
        }
      } finally {
        await c.end();
      }
    }, 60_000);
  }
);
