// @vitest-environment node
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { hashOperatorCredential } from '@/lib/restaurant/operator-credentials';

// DEV-277: the goods-receiving "Approved by" list and the server's own approver check
// must agree, person for person, on a real database under row-level security.

const runtimeUrl = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.M8_TEST_OWNER_DATABASE_URL;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;
const suffix = randomUUID();
const id = (key: string) => `d277-${key}-${suffix}`;
const organizationId = id('business');
const branchId = id('branch');
const elsewhereId = id('elsewhere');
const receiverId = id('receiver');
const pin = '3547';

type Member = {
  key: string;
  rights: string[];
  branch: string | null;
  status?: 'ACTIVE' | 'INACTIVE';
  code?: 'set' | 'none' | 'locked';
};
const both = ['pharmacy:procurement', 'pharmacy:procurement-approve'];
const members: Member[] = [
  { key: 'receiver', rights: ['pharmacy:procurement'], branch: branchId },
  { key: 'approver', rights: both, branch: branchId },
  { key: 'second approver', rights: both, branch: branchId },
  { key: 'buyer without approval', rights: ['pharmacy:procurement'], branch: branchId },
  { key: 'dispenser only', rights: ['pharmacy:dispense'], branch: branchId },
  { key: 'other branch', rights: both, branch: elsewhereId },
  { key: 'inactive', rights: both, branch: branchId, status: 'INACTIVE' },
  { key: 'no code', rights: both, branch: branchId, code: 'none' },
  { key: 'locked code', rights: both, branch: branchId, code: 'locked' },
];
const offeredKeys = ['approver', 'second approver'];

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
    await owner.query(
      `INSERT INTO organizations (id,slug,"legalName","displayName",vertical,status,"deploymentMode","requireApprovalAuthenticator","createdAt","updatedAt")
       VALUES ($1,$1,'Test pharmacy','Test pharmacy','PHARMACY','ACTIVE','SHARED',false,now(),now())`,
      [organizationId]
    );
    await owner.query(
      `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt")
       VALUES ($1,$2,'Pharmacy','Pharmacy',now())`,
      [organizationId + '-department', organizationId]
    );
    for (const branch of [branchId, elsewhereId]) {
      await owner.query(
        `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","createdAt","updatedAt")
         VALUES ($1,$2,$1,'Fixture branch','Test Road','Lahore','PB',now(),now())`,
        [branch, organizationId]
      );
    }
    const hash = await hashOperatorCredential('PIN', pin);
    for (const member of members) {
      const user = id(member.key);
      await owner.query(
        `INSERT INTO users (id,"organizationId",name,email,department,title,role,status,"updatedAt")
         VALUES ($1,$2,$3,$4,'Pharmacy','Staff','EMPLOYEE',$5,now())`,
        [
          user,
          organizationId,
          member.key,
          user.replaceAll(' ', '-') + '@example.test',
          member.status ?? 'ACTIVE',
        ]
      );
      if (member.branch) {
        await owner.query(
          `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId",active,"updatedAt")
           VALUES ($1,$2,$3,$4,true,now())`,
          [user + '-assignment', organizationId, member.branch, user]
        );
      }
      for (const capability of member.rights) {
        await owner.query(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt")
           VALUES ($1,$2,$3,$4,'ALLOW','Approver list fixture',now())`,
          [user + capability, organizationId, user, capability]
        );
      }
      if (member.code === 'none') continue;
      await owner.query(
        `INSERT INTO restaurant_staff_profiles (id,"organizationId","userId","displayName",status,"updatedAt")
         VALUES ($1,$2,$3,$4,'ACTIVE',now())`,
        [user + '-staff', organizationId, user, member.key]
      );
      await owner.query(
        `INSERT INTO restaurant_operator_credentials (id,"organizationId","staffProfileId",type,"credentialHash","lockedUntil","updatedAt")
         VALUES ($1,$2,$3,'PIN',$4,$5,now())`,
        [
          user + '-credential',
          organizationId,
          user + '-staff',
          hash,
          member.code === 'locked' ? new Date(Date.now() + 3_600_000) : null,
        ]
      );
    }
    await owner.query('COMMIT');
  } finally {
    await owner.end();
  }
}

describe.skipIf(!runtimeUrl || !ownerUrl)('DEV-277 goods-receiving approver list', () => {
  let offered: string[];
  let verify: (approverId: string) => Promise<unknown>;
  let blocked: unknown;

  beforeAll(async () => {
    const scoped = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await seed();
    const db = scoped.createTenantDb(organizationId, receiverId);
    const { purchasingWorkspace, approversForReceivingBranch } =
      await import('@/lib/pharmacy/purchasing-console');
    const purchase = await import('@/lib/pharmacy/purchase-approval');
    blocked = { blocked: purchase.APPROVAL_BLOCKED };
    const workspace = await purchasingWorkspace(db, { organizationId, actorId: receiverId });
    offered = approversForReceivingBranch(workspace.procurementApprovers, branchId, receiverId).map(
      (person) => person.id
    );
    verify = (approverId) =>
      purchase.verifyPurchaseApprover(db, { organizationId, branchId, approverId, pin });
  }, 60000);

  it('lists exactly the people holding both rights, set up with a code, at this branch', () => {
    expect([...offered].sort()).toEqual(offeredKeys.map(id).sort());
  });

  it('only lists people the server accepts with their correct code', async () => {
    expect(offered.length).toBeGreaterThan(0);
    for (const approverId of offered) {
      await expect(verify(approverId)).resolves.toEqual({ verified: true });
    }
  });

  it('leaves out, and the server refuses, someone who can buy but not approve', async () => {
    const person = id('buyer without approval');
    expect(offered).not.toContain(person);
    await expect(verify(person)).resolves.toEqual(blocked);
  });

  it.each(members.filter((member) => !offeredKeys.includes(member.key)))(
    'leaves out, and the server refuses, $key',
    async (member) => {
      const person = id(member.key);
      expect(offered).not.toContain(person);
      await expect(verify(person)).resolves.toEqual(blocked);
    }
  );
});
