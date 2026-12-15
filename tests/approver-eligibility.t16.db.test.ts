// @vitest-environment node
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { TRPCContext } from '@/server/trpc';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { hashOperatorCredential } from '@/lib/restaurant/operator-credentials';

// Exercise the real witness decision, stopping before any stock or register write.
vi.mock('@/lib/pharmacy/controlled-register', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pharmacy/controlled-register')>()),
  appendControlledCorrection: vi.fn(() => {
    throw new Error('T16 register write boundary');
  }),
}));

const runtimeUrl = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.M8_TEST_OWNER_DATABASE_URL;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;
const suffix = randomUUID();
const id = (key: string) => `t16-${key}-${suffix}`;
const organizationId = id('business');
const otherOrg = id('other-business');
const branchId = id('branch');
const actorId = id('requester');
const scope = { organizationId, branchId, actorId };
const pin = '3547';
const refused = ['inactive', 'other business', 'other branch'] as const;
type Member = 'eligible' | (typeof refused)[number];

async function seed() {
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    const role = await owner.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    await owner.query('BEGIN');
    await owner.query("SET LOCAL app.is_platform_admin = 'true'");
    for (const org of [organizationId, otherOrg]) {
      await owner.query(
        `INSERT INTO organizations (id,slug,"legalName","displayName",vertical,status,"deploymentMode","requireApprovalAuthenticator","createdAt","updatedAt")
         VALUES ($1,$1,'Test pharmacy','Test pharmacy','PHARMACY','ACTIVE','SHARED',false,now(),now())`,
        [org]
      );
      await owner.query(
        `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt")
        VALUES ($1,$2,'Pharmacy','Pharmacy',now())`,
        [org + '-department', org]
      );
    }
    for (const [branch, org] of [
      [branchId, organizationId],
      [id('elsewhere'), organizationId],
      [id('foreign'), otherOrg],
    ]) {
      await owner.query(
        `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","createdAt","updatedAt")
        VALUES ($1,$2,$1,'Fixture branch','Test Road','Lahore','PB',now(),now())`,
        [branch, org]
      );
    }
    const hash = await hashOperatorCredential('PIN', pin);
    for (const member of ['requester', 'eligible', ...refused]) {
      const user = id(member);
      const org = member === 'other business' ? otherOrg : organizationId;
      const branch =
        org === otherOrg ? id('foreign') : member === 'other branch' ? id('elsewhere') : branchId;
      await owner.query(
        `INSERT INTO users (id,"organizationId",name,email,department,title,role,status,"updatedAt")
        VALUES ($1,$2,$3,$4,'Pharmacy','Staff','EMPLOYEE',$5,now())`,
        [
          user,
          org,
          member,
          user.replaceAll(' ', '-') + '@example.test',
          member === 'inactive' ? 'INACTIVE' : 'ACTIVE',
        ]
      );
      await owner.query(
        `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId",active,"updatedAt")
        VALUES ($1,$2,$3,$4,true,now())`,
        [user + '-assignment', org, branch, user]
      );
      for (const capability of member === 'requester'
        ? ['pharmacy:safety']
        : [
            'pharmacy:dispense',
            'pharmacy:manage',
            'pharmacy:procurement',
            'pharmacy:procurement-approve',
          ]) {
        await owner.query(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt")
          VALUES ($1,$2,$3,$4,'ALLOW','Eligibility fixture',now())`,
          [user + capability, org, user, capability]
        );
      }
      if (member === 'requester') continue;
      await owner.query(
        `INSERT INTO restaurant_staff_profiles (id,"organizationId","userId","displayName",status,"updatedAt")
        VALUES ($1,$2,$3,$4,'ACTIVE',now())`,
        [user + '-staff', org, user, member]
      );
      await owner.query(
        `INSERT INTO restaurant_operator_credentials (id,"organizationId","staffProfileId",type,"credentialHash","updatedAt")
        VALUES ($1,$2,$3,'PIN',$4,now())`,
        [user + '-credential', org, user + '-staff', hash]
      );
    }
    await owner.query('COMMIT');
  } finally {
    await owner.end();
  }
}

describe.skipIf(!runtimeUrl || !ownerUrl)('T16 approver eligibility', () => {
  let db: ReturnType<typeof import('@/lib/tenancy/scoped-db').createTenantDb>;
  let purchase: typeof import('@/lib/pharmacy/purchase-approval');
  let counter: typeof import('@/lib/pharmacy/counter-line-approval');
  const witnessDecisions = new Map<Member, 'accepted' | 'refused'>();
  beforeAll(async () => {
    const scoped = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await seed();
    db = scoped.createTenantDb(organizationId, actorId);
    purchase = await import('@/lib/pharmacy/purchase-approval');
    counter = await import('@/lib/pharmacy/counter-line-approval');
    const { pharmacySafetyRouter } = await import('@/server/routers/pharmacy-safety');
    const caller = pharmacySafetyRouter.createCaller({
      db,
      entitlements: { organizationId, modules: [] },
      session: {
        expires: 'later',
        user: {
          id: actorId,
          name: 'Requester',
          organizationId,
          role: 'EMPLOYEE',
          department: 'Pharmacy',
          status: 'ACTIVE',
        },
      },
      organization: { id: organizationId, vertical: 'PHARMACY' },
      support: null,
      requestMeta: { ip: null, userAgent: null },
      audit: { detail: {} },
    } as unknown as TRPCContext);
    for (const member of ['eligible', ...refused] as const) {
      try {
        const result = await caller.recordCorrection({
          branchId,
          staffProfileId: id(member) + '-staff',
          pin,
          correctsEntryId: id('synthetic-entry'),
          correctionReason: 'Fixture quantity correction',
          quantityCanonicalUnits: 1,
        });
        expect(result).toEqual({ blocked: 'A different qualified person must enter their PIN.' });
        witnessDecisions.set(member, 'refused');
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'T16 register write boundary')
          throw error;
        witnessDecisions.set(member, 'accepted');
      }
    }
  }, 60000);

  const verifyPurchase = (member: Member) =>
    purchase.verifyPurchaseApprover(db, { ...scope, approverId: id(member), pin });
  const managerOverride = (member: Member) =>
    counter.authorizeCounterApproval(db, scope, 'SCANNED_PACK_FEFO', {
      staffProfileId: id(member) + '-staff',
      pin,
    });

  it('accepts an active branch member as a correction witness', () => {
    expect(witnessDecisions.get('eligible')).toBe('accepted');
  });
  it('accepts an active branch member for purchase approval', async () => {
    await expect(verifyPurchase('eligible')).resolves.toEqual({ verified: true });
  });
  it('accepts an active branch manager for a scanned-pack override', async () => {
    await expect(managerOverride('eligible')).resolves.toMatchObject({
      approvedByUserId: id('eligible'),
    });
  });
  for (const member of refused) {
    // V36 / DEV-277: recordCorrection accepts an otherwise qualified witness from another branch.
    const witnessTest = member === 'other branch' ? it.fails : it;
    witnessTest(`refuses the ${member} correction witness`, () => {
      expect(witnessDecisions.get(member)).toBe('refused');
    });
    it(`refuses the ${member} purchase approver`, async () => {
      await expect(verifyPurchase(member)).resolves.toEqual({ blocked: purchase.APPROVAL_BLOCKED });
    });
    it(`refuses the ${member} manager PIN override`, async () => {
      await expect(managerOverride(member)).rejects.toBeInstanceOf(counter.CounterApprovalDenied);
    });
  }
});
