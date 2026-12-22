// @vitest-environment node
/**
 * DEV-103 — who counts as "someone else who could approve" reversing a supplier expense invoice,
 * against PostgreSQL as the restricted runtime role. The set `otherApReversalApprovers` returns
 * must be exactly the set of people the real reversal procedure lets approve: every candidate
 * below really tries to reverse an invoice the recorder entered, through the AP router with their
 * own session and PIN, and the two sets are compared. Candidates: a second owner with and without
 * the counter grant, with a counter DENY, with an admin:access or finance:read DENY, inactive, on
 * leave, without a PIN, assigned only to another branch, managers who are not owner-level, and an
 * owner of another organization. The card-terminal rule itself is unchanged: with its counter gate
 * it still leaves out the owners without counter access. Skips without a database URL.
 */
import { createHmac, randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PHARMACY_MODULES, PHARMACY_ROLE_TEMPLATES } from '@/lib/vertical-catalog';
import type { TRPCContext } from '@/server/trpc';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

function codeAt(secretB32: string, at: Date): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secretB32) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at.getTime() / 30_000)));
  const hmac = createHmac('sha1', key).update(counter).digest();
  const value = hmac.readUInt32BE(hmac[hmac.length - 1] & 0xf) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, '0');
}

const runtimeUrl = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.M8_TEST_OWNER_DATABASE_URL;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;
const describeDb = runtimeUrl && ownerUrl ? describe : describe.skip;
const suffix = randomBytes(5).toString('hex');
const id = (label: string) => `apappr_${label}_${suffix}`;
const organizationId = id('org');
const otherOrganizationId = id('org_other');
/** An organization with two owners, the second without the counter grant. */
const pairOrganizationId = id('org_pair');
const pairBranchId = id('branch_pair');
const branchId = id('branch');
const otherBranchId = id('branch_other');
const recorderId = id('recorder');
const PIN = '2468';

type Candidate = {
  key: string;
  organizationId: string;
  role: 'ADMIN' | 'EMPLOYEE';
  /** The manager and finance roles differ only in the finance grant. */
  orgRole:
    | 'owner'
    | 'finance'
    | 'manager'
    | 'system_finance'
    | 'owner-operator'
    | 'cashier'
    | 'inventory'
    | 'pharmacist'
    | null;
  status: 'ACTIVE' | 'INACTIVE' | 'ON_LEAVE';
  pin: boolean;
  deny?: string;
  assignedTo?: string;
  /** Personal ALLOW grants, for example the owner's all-branches grant. */
  grants?: string[];
};

const administratorWithoutFinance: Candidate = {
  key: 'admin_without_finance',
  organizationId,
  role: 'ADMIN',
  orgRole: 'manager',
  status: 'ACTIVE',
  pin: true,
};

const rolelessAdministrator: Candidate = {
  ...administratorWithoutFinance,
  key: 'roleless_admin',
  orgRole: null,
};

const readOnlyAdministrator: Candidate = { ...administratorWithoutFinance, key: 'read_only_admin' };

const ownerWithManageDeny: Candidate = {
  ...readOnlyAdministrator,
  key: 'owner_manage_deny',
  orgRole: 'owner',
  deny: 'finance:manage',
};

const candidates: Candidate[] = [
  administratorWithoutFinance,
  {
    key: 'owner_counter',
    organizationId,
    role: 'ADMIN',
    orgRole: 'owner',
    status: 'ACTIVE',
    pin: true,
  },
  {
    key: 'owner_no_counter',
    organizationId,
    role: 'ADMIN',
    orgRole: 'finance',
    status: 'ACTIVE',
    pin: true,
    // OW4: a finance administrator is not the owner: they reach the branch they are assigned to.
    assignedTo: branchId,
  },
  {
    key: 'finance_admin_unassigned',
    organizationId,
    role: 'ADMIN',
    orgRole: 'finance',
    status: 'ACTIVE',
    pin: true,
  },
  {
    key: 'finance_admin_other_branch',
    organizationId,
    role: 'ADMIN',
    orgRole: 'finance',
    status: 'ACTIVE',
    pin: true,
    assignedTo: otherBranchId,
  },
  {
    key: 'finance_holder_other_branch',
    organizationId,
    role: 'ADMIN',
    orgRole: 'finance',
    status: 'ACTIVE',
    pin: true,
    assignedTo: otherBranchId,
    grants: ['pharmacy:all-branches'],
  },
  {
    key: 'owner_counter_deny',
    organizationId,
    role: 'ADMIN',
    orgRole: 'owner',
    status: 'ACTIVE',
    pin: true,
    deny: 'pharmacy:counter',
    // OW4: any deny stops them being the owner (organisation-wide), so they work at this branch
    // by assignment, which is what this case is about: a counter deny does not matter here.
    assignedTo: branchId,
  },
  {
    key: 'owner_admin_deny',
    organizationId,
    role: 'ADMIN',
    orgRole: 'owner',
    status: 'ACTIVE',
    pin: true,
    deny: 'admin:access',
  },
  {
    key: 'owner_finance_deny',
    organizationId,
    role: 'ADMIN',
    orgRole: 'owner',
    status: 'ACTIVE',
    pin: true,
    deny: 'finance:read',
  },
  {
    key: 'owner_inactive',
    organizationId,
    role: 'ADMIN',
    orgRole: 'owner',
    status: 'INACTIVE',
    pin: true,
  },
  {
    key: 'owner_on_leave',
    organizationId,
    role: 'ADMIN',
    orgRole: 'owner',
    status: 'ON_LEAVE',
    pin: true,
  },
  {
    key: 'owner_no_pin',
    organizationId,
    role: 'ADMIN',
    orgRole: 'owner',
    status: 'ACTIVE',
    pin: false,
  },
  {
    key: 'owner_other_branch',
    organizationId,
    role: 'ADMIN',
    orgRole: 'owner',
    status: 'ACTIVE',
    pin: true,
    assignedTo: otherBranchId,
  },
  {
    key: 'manager_here',
    organizationId,
    role: 'EMPLOYEE',
    orgRole: 'owner',
    status: 'ACTIVE',
    pin: true,
    assignedTo: branchId,
  },
  {
    key: 'manager_other_branch',
    organizationId,
    role: 'EMPLOYEE',
    orgRole: 'owner',
    status: 'ACTIVE',
    pin: true,
    assignedTo: otherBranchId,
  },
  {
    key: 'owner_other_org',
    organizationId: otherOrganizationId,
    role: 'ADMIN',
    orgRole: 'owner',
    status: 'ACTIVE',
    pin: true,
  },
];
const financeScenarios = (['finance', 'owner-operator'] as const).map((roleKey, index) => {
  const orgRole = roleKey === 'finance' ? 'system_finance' : roleKey;
  const branch = id(`finance_branch_${index}`);
  // OW4: a finance administrator works at the branch they are assigned to.
  const maker: Candidate = {
    ...administratorWithoutFinance,
    key: `${roleKey}_maker`,
    orgRole,
    assignedTo: branch,
  };
  const signer: Candidate = { ...maker, key: `${roleKey}_signer` };
  return { roleKey, maker, signer, branch };
});
const financeEmployee: Candidate = {
  ...administratorWithoutFinance,
  key: 'finance_employee',
  role: 'EMPLOYEE',
  orgRole: 'system_finance',
  pin: false,
  assignedTo: branchId,
};
const readOnlyEmployee: Candidate = {
  ...financeEmployee,
  key: 'finance_read_only',
  deny: 'finance:manage',
};
const comparisonEmployee: Candidate = { ...financeEmployee, key: 'comparison_employee' };
const comparisonWithoutMoney: Candidate = {
  ...comparisonEmployee,
  key: 'comparison_without_money',
  deny: 'reports:financial',
};
const employeeJobBranch = id('employee_jobs_branch');
const financePayer: Candidate = { ...financeEmployee, key: 'finance_payer' };
const financePayerWithPin: Candidate = {
  ...financePayer,
  key: 'finance_payer_with_pin',
  pin: true,
};
const employeeJobPayer = {
  ...financePayer,
  key: 'employee_job_payer',
  assignedTo: employeeJobBranch,
};
const employeeJobMaker = {
  ...financeEmployee,
  key: 'employee_jobs_maker',
  assignedTo: employeeJobBranch,
};
const excludedRoles = ['cashier', 'pharmacist', 'inventory', 'manager'] as const;
const excludedEmployees = excludedRoles.map((orgRole): Candidate => ({
  ...financeEmployee,
  key: orgRole,
  orgRole,
  organizationId: pairOrganizationId,
  assignedTo: pairBranchId,
}));
const userId = (candidate: Candidate) => id(candidate.key);
const pairRecorder: Candidate = {
  key: 'pair_recorder',
  organizationId: pairOrganizationId,
  role: 'ADMIN',
  orgRole: 'owner',
  status: 'ACTIVE',
  pin: true,
};
const pairOwner: Candidate = {
  key: 'pair_owner_no_counter',
  organizationId: pairOrganizationId,
  role: 'ADMIN',
  orgRole: 'finance',
  status: 'ACTIVE',
  pin: true,
  // OW4: a finance administrator is not the owner: they work at the branch they are assigned to.
  assignedTo: pairBranchId,
};

type Deps = {
  withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
  createTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['createTenantDb'];
  ap: typeof import('./ap-invoices');
  approvers: typeof import('./ap-reversal-approvers');
  cardTerminal: typeof import('@/lib/pharmacy/card-terminal/review-approvers');
  router: (typeof import('@/server/routers/pharmacy-ap-invoices'))['pharmacyApInvoicesRouter'];
};
let deps: Deps;
const recorder = { organizationId, branchId, actorId: recorderId };
const inTenant = <T>(work: (db: ScopedDb) => Promise<T>) =>
  deps.withTenantDb(organizationId, work, { timeout: 30_000 });
const day = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  if (!runtimeUrl || !ownerUrl) return;
  const [scoped, ap, approvers, cardTerminal, routerModule, guard, credentials] = await Promise.all(
    [
      import('@/lib/tenancy/scoped-db'),
      import('./ap-invoices'),
      import('./ap-reversal-approvers'),
      import('@/lib/pharmacy/card-terminal/review-approvers'),
      import('@/server/routers/pharmacy-ap-invoices'),
      import('@/lib/testing/rls-role-guard'),
      import('@/lib/restaurant/operator-credentials'),
    ]
  );
  deps = {
    withTenantDb: scoped.withTenantDb,
    createTenantDb: scoped.createTenantDb,
    ap,
    approvers,
    cardTerminal,
    router: routerModule.pharmacyApInvoicesRouter,
  };
  await guard.assertRlsEnforcingRole(scoped.withPlatformDb);
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query(`SET app.is_platform_admin = 'true'`);
    for (const [org, slug] of [
      [organizationId, `apappr-${suffix}`],
      [otherOrganizationId, `apappr-other-${suffix}`],
      [pairOrganizationId, `apappr-pair-${suffix}`],
    ]) {
      // DEV-961: these reversals are approved with fixed PINs, which apply while the owner has
      // the authenticator for approvals turned off.
      await client.query(
        `INSERT INTO organizations (id,slug,"legalName","displayName",vertical,status,currency,"deploymentMode","requireApprovalAuthenticator","createdAt","updatedAt") VALUES ($1,$2,'AP approver fixture','AP approver fixture','PHARMACY','ACTIVE','PKR','SHARED',false,now(),now())`,
        [org, slug]
      );
      // Disable the petty-cash allowance for the shared scenarios and explicitly leave the
      // supplier limit unset. The separate organization keeps its provisioning defaults.
      if (org === organizationId)
        await client.query(
          'UPDATE organizations SET "supplierPaymentApprovalLimitMinor"=NULL,"pettyCashAllowanceMinor"=0 WHERE id=$1',
          [org]
        );
      await client.query(
        `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'Pharmacy','Pharmacy',now())`,
        [`${org}_department`, org]
      );
      await client.query(
        `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,'owner','Owner',true,now()), ($3,$2,'custom-finance','Custom finance',false,now())`,
        [`${org}_owner`, org, `${org}_finance`]
      );
      // Exercise both existing wildcard grants and the actual pharmacy Owner template,
      // which has pharmacy:* and report grants, but no finance:read grant.
      const ownerGrants =
        org === pairOrganizationId
          ? PHARMACY_ROLE_TEMPLATES.find((role) => role.key === 'owner')!.capabilities
          : ['*'];
      for (const capability of ownerGrants) {
        await client.query(
          `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,$4,'ALLOW')`,
          [`${org}_owner_${capability}`, org, `${org}_owner`, capability]
        );
      }
      // A finance manager who can read statements and approve reversals, without counter access.
      for (const capability of [
        'admin:access',
        'finance:read',
        'finance:manage',
        'pharmacy:manage',
        'reports:financial',
        'reports:operational',
      ]) {
        await client.query(
          `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,$4,'ALLOW')`,
          [`${org}_finance_${capability}`, org, `${org}_finance`, capability]
        );
      }
    }
    await client.query(
      `INSERT INTO organization_roles (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'manager','Manager',now())`,
      [`${organizationId}_manager`, organizationId]
    );
    for (const capability of [
      'admin:access',
      'pharmacy:manage',
      'reports:financial',
      'reports:operational',
    ]) {
      await client.query(
        `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,$4,'ALLOW')`,
        [id(`manager_${capability}`), organizationId, `${organizationId}_manager`, capability]
      );
    }
    for (const { roleKey, maker } of financeScenarios) {
      const template = PHARMACY_ROLE_TEMPLATES.find((role) => role.key === roleKey)!;
      const roleId = `${organizationId}_${maker.orgRole}`;
      await client.query(
        `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,$3,$4,true,now())`,
        [roleId, organizationId, roleKey, template.name]
      );
      for (const grant of template.capabilities)
        await client.query(
          `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,$4,'ALLOW')`,
          [`${roleId}_${grant}`, organizationId, roleId, grant]
        );
    }
    for (const [branch, org, code] of [
      [branchId, organizationId, `AA-${suffix}`],
      [employeeJobBranch, organizationId, `AJ-${suffix}`],
      [otherBranchId, organizationId, `AB-${suffix}`],
      [id('branch_b'), otherOrganizationId, `AC-${suffix}`],
      [pairBranchId, pairOrganizationId, `AD-${suffix}`],
      ...financeScenarios.map(({ branch, roleKey }) => [
        branch,
        organizationId,
        `${roleKey}-${suffix}`,
      ]),
    ]) {
      await client.query(
        `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","createdAt","updatedAt") VALUES ($1,$2,$3,'Approver pharmacy','1 Test Road','Lahore','PB',now(),now())`,
        [branch, org, code]
      );
    }
    for (const key of excludedRoles) {
      const roleId = pairOrganizationId + '_' + key;
      const template = PHARMACY_ROLE_TEMPLATES.find((role) => role.key === key)!;
      await client.query(
        'INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,$3,$4,true,now())',
        [roleId, pairOrganizationId, key, template.name]
      );
      for (const capability of template.capabilities) {
        await client.query(
          `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,$4,'ALLOW')`,
          [roleId + '_' + capability, pairOrganizationId, roleId, capability]
        );
      }
    }
    const pinHash = await credentials.hashOperatorCredential('PIN', PIN);
    const people: Candidate[] = [
      {
        key: 'recorder',
        organizationId,
        role: 'ADMIN',
        orgRole: 'owner',
        status: 'ACTIVE',
        pin: true,
      },
      ...candidates,
      financeEmployee,
      employeeJobMaker,
      readOnlyEmployee,
      comparisonEmployee,
      comparisonWithoutMoney,
      financePayer,
      financePayerWithPin,
      employeeJobPayer,
      ...excludedEmployees,
      rolelessAdministrator,
      readOnlyAdministrator,
      ownerWithManageDeny,
      ...financeScenarios.flatMap(({ maker, signer }) => [maker, signer]),
      pairRecorder,
      pairOwner,
    ];
    for (const person of people) {
      const user = userId(person);
      const org = person.organizationId;
      await client.query(
        `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,$3,$4,$5,'Pharmacy','Staff',$6,$7,now())`,
        [
          user,
          org,
          person.orgRole ? `${org}_${person.orgRole}` : null,
          `Person ${person.key}`,
          `${user}@ap-approvers.test`,
          person.role,
          financeScenarios.some(({ maker, signer }) => person === maker || person === signer)
            ? 'INACTIVE'
            : person.status,
        ]
      );
      await client.query(
        `INSERT INTO restaurant_staff_profiles (id,"organizationId","userId","displayName",status,"updatedAt") VALUES ($1,$2,$3,'Staff','ACTIVE',now())`,
        [`${user}_staff`, org, user]
      );
      if (person.pin) {
        await client.query(
          `INSERT INTO restaurant_operator_credentials (id,"organizationId","staffProfileId",type,"credentialHash","updatedAt") VALUES ($1,$2,$3,'PIN',$4,now())`,
          [`${user}_pin`, org, `${user}_staff`, pinHash]
        );
      }
      // The Finance template alone cannot approve a set-off. This signer has the
      // separate management approval grant required by the existing maker-checker rule.
      if (
        financeScenarios.some(({ roleKey, signer }) => roleKey === 'finance' && signer === person)
      ) {
        await client.query(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,'pharmacy:manage','ALLOW','independent approver',now())`,
          [`${user}_approval`, org, user]
        );
      }
      if (person === readOnlyAdministrator) {
        await client.query(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,'finance:read','ALLOW','read only',now())`,
          [`${user}_read`, org, user]
        );
      }
      if (person === rolelessAdministrator) {
        for (const capability of ['reports:operational', 'reports:financial', 'pharmacy:manage']) {
          await client.query(
            `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,$4,'ALLOW','isolated prerequisite',now())`,
            [`${user}_${capability}`, org, user, capability]
          );
        }
      }
      for (const capability of person.grants ?? []) {
        await client.query(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,$4,'ALLOW','owner-given access',now())`,
          [`${user}_grant_${capability}`, org, user, capability]
        );
      }
      if (person.deny) {
        await client.query(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,$4,'DENY','fixture',now())`,
          [`${user}_deny`, org, user, person.deny]
        );
      }
      // OW4: the read-only administrator and the owner with a manage deny work at every branch
      // these cases use; a role ADMIN reaches a branch only by assignment.
      const worksAt = [
        ...(person.assignedTo ? [person.assignedTo] : []),
        ...(person === readOnlyAdministrator || person === ownerWithManageDeny
          ? [branchId, employeeJobBranch, ...financeScenarios.map((scenario) => scenario.branch)]
          : []),
      ];
      for (const [index, branch] of worksAt.entries()) {
        await client.query(
          `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId",active,"updatedAt") VALUES ($1,$2,$3,$4,true,now())`,
          [`${user}_assignment_${index}`, org, branch, user]
        );
      }
      if (person === comparisonEmployee)
        await client.query(
          `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId",active,"updatedAt") VALUES ($1,$2,$3,$4,true,now())`,
          [id('comparison-second'), org, employeeJobBranch, user]
        );
    }
  } finally {
    await client.end();
  }
}, 120_000);

async function recordBill(
  n: number,
  scope: { organizationId: string; branchId: string; actorId: string } = recorder
) {
  const result = await deps.withTenantDb(
    scope.organizationId,
    (db) =>
      deps.ap.recordApInvoice(db, scope, {
        branchId: scope.branchId,
        createKey: `apappr-bill-${suffix}-${n}`,
        reference: `AA-${suffix}-${n}`,
        payeeName: 'K-Electric',
        supplierInvoiceRef: `KE-${suffix}-${n}`,
        invoiceDate: day(-10),
        dueDate: day(-3),
        amountMinor: 12_345,
        currency: 'PKR',
        description: 'Electricity',
        evidenceReference: 'Bill scan',
      }),
    { timeout: 30_000 }
  );
  return result.invoice;
}

/** The candidate's own session, as the app builds it, calling the real reversal procedure. */
function contextFor(candidate: Candidate): TRPCContext {
  const org = candidate.organizationId;
  return {
    db: deps.createTenantDb(org, userId(candidate)),
    entitlements: {
      organizationId: org,
      enabledModules: ['pharmacy-finance', 'pharmacy-reports'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    session: {
      expires: 'later',
      user: {
        id: userId(candidate),
        role: candidate.role,
        department: 'Pharmacy',
        status: candidate.status,
        organizationId: org,
        name: `Person ${candidate.key}`,
      },
    },
    organization: { id: org, vertical: 'PHARMACY', timezone: 'Asia/Karachi' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext;
}

function callerFor(candidate: Candidate) {
  return deps.router.createCaller(contextFor(candidate));
}

describeDb('DEV-103 who else could approve a supplier expense invoice reversal', () => {
  it('requires finance access to open the supplier reversal list', async () => {
    await expect(
      callerFor(administratorWithoutFinance).reversalSearch({ branchId })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      callerFor(pairRecorder).reversalSearch({ branchId: pairBranchId })
    ).resolves.toMatchObject({ invoices: expect.any(Array) });
    await expect(
      callerFor(pairOwner).reversalSearch({ branchId: pairBranchId })
    ).resolves.toMatchObject({
      invoices: expect.any(Array),
    });
  });

  it('counts exactly the people the reversal procedure lets approve, and no one else', async () => {
    const counted = await inTenant((db) => deps.approvers.otherApReversalApprovers(db, recorder));
    const countedKeys = new Set(
      counted.map((person) => candidates.find((c) => userId(c) === person.id)?.key ?? person.id)
    );

    const approved = new Set<string>();
    const refusals: Record<string, string> = {};
    let n = 0;
    for (const candidate of candidates) {
      n += 1;
      const bill = await recordBill(n);
      try {
        const reversed = await callerFor(candidate).reverseInvoice({
          branchId,
          invoiceId: bill.id,
          commandKey: `apappr-rev-${suffix}-${n}`,
          reason: 'Entered twice',
          pin: PIN,
        });
        expect(reversed).toMatchObject({ status: 'REVERSED', reversedByUserId: userId(candidate) });
        approved.add(candidate.key);
      } catch (error) {
        refusals[candidate.key] = (error as { code?: string }).code ?? String(error);
        // A refused attempt changed nothing: the invoice is still posted.
        const after = await inTenant((db) =>
          db.pharmacyApInvoice.findFirst({ where: { organizationId, id: bill.id } })
        );
        expect(after?.status).toBe('POSTED');
      }
    }

    expect([...countedKeys].sort()).toEqual([...approved].sort());
    // Spelled out, so a change to either side shows which person moved.
    expect([...approved].sort()).toEqual(
      [
        'owner_counter',
        'owner_counter_deny',
        'owner_no_counter',
        'owner_other_branch',
        'finance_holder_other_branch',
      ].sort()
    );
    for (const key of [
      'admin_without_finance',
      'owner_admin_deny',
      'owner_finance_deny',
      'owner_inactive',
      'owner_on_leave',
      'owner_no_pin',
      'manager_here',
      'manager_other_branch',
      'owner_other_org',
      // OW4: a finance administrator who is not assigned to the branch reaches nothing there.
      'finance_admin_unassigned',
      'finance_admin_other_branch',
    ]) {
      expect(refusals[key], key).toMatch(/FORBIDDEN|UNAUTHORIZED/);
    }
  }, 180_000);

  it('leaves the card-terminal rule as it was: its counter gate still drops owners without counter access', async () => {
    const cardTerminal = await inTenant((db) =>
      deps.cardTerminal.otherCardTerminalReviewers(db, recorder)
    );
    const keys = cardTerminal
      .map((person) => candidates.find((c) => userId(c) === person.id)?.key ?? person.id)
      .sort();
    expect(keys).not.toContain('owner_no_counter');
    expect(keys).not.toContain('owner_counter_deny');
    expect(keys).toContain('owner_counter');
  });

  it('a recorder whose only other owner has no counter grant must ask them, not self-approve', async () => {
    const pairScope = {
      organizationId: pairOrganizationId,
      branchId: pairBranchId,
      actorId: userId(pairRecorder),
    };
    // The card-terminal rule would see nobody else, so the recorder could self-approve; the
    // reversal procedures would let the second owner approve, so the recorder may not.
    const cardTerminal = await deps.withTenantDb(pairOrganizationId, (db) =>
      deps.cardTerminal.otherCardTerminalReviewers(db, pairScope)
    );
    expect(cardTerminal).toEqual([]);
    const counted = await deps.withTenantDb(pairOrganizationId, (db) =>
      deps.approvers.otherApReversalApprovers(db, pairScope)
    );
    expect(counted).toEqual([{ id: userId(pairOwner), name: 'Person pair_owner_no_counter' }]);

    const bill = await recordBill(100, pairScope);
    const reverse = (candidate: Candidate, key: string) =>
      callerFor(candidate).reverseInvoice({
        branchId: pairBranchId,
        invoiceId: bill.id,
        commandKey: `apappr-rev-${suffix}-${key}`,
        reason: 'Entered twice',
        pin: PIN,
      });
    await expect(reverse(pairRecorder, 'self')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message:
        'Another manager or owner must reverse an entry you recorded. Ask Person pair_owner_no_counter or another manager or owner to reverse it.',
    });
    const after = await deps.withTenantDb(pairOrganizationId, (db) =>
      db.pharmacyApInvoice.findFirst({ where: { organizationId: pairOrganizationId, id: bill.id } })
    );
    expect(after?.status).toBe('POSTED');
    await expect(reverse(pairOwner, 'second')).resolves.toMatchObject({
      status: 'REVERSED',
      reversedByUserId: userId(pairOwner),
      createdByUserId: userId(pairRecorder),
    });
  }, 60_000);
});

/** Use the same valid command for all three callers. Checking the specific finance refusal
 * catches accidental denials from missing input, branch scope, PIN or maker-checker rules. */
async function checkFinance<T>(
  run: (ctx: TRPCContext) => Promise<T>,
  allowed: Candidate,
  access: 'read' | 'manage'
): Promise<T> {
  for (const candidate of [
    rolelessAdministrator,
    administratorWithoutFinance,
    candidates.find((person) => person.key === 'owner_finance_deny')!,
  ]) {
    await expect(run(contextFor(candidate)), candidate.key).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Finance permission is required.',
    });
  }
  for (const readOnly of [readOnlyAdministrator, ownerWithManageDeny]) {
    if (access === 'manage') {
      await expect(run(contextFor(readOnly))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Finance permission is required.',
      });
    } else {
      await run(contextFor(readOnly));
    }
  }
  return run(contextFor(allowed));
}

describeDb('DEV-969 pharmacy accounts require a live finance grant', () => {
  beforeAll(async () => {
    // Isolate the pre-existing approver-enumeration fixtures above from these additional users.
    await inTenant((db) =>
      db.user.updateMany({
        where: {
          id: {
            in: financeScenarios.flatMap(({ maker, signer }) => [userId(maker), userId(signer)]),
          },
        },
        data: { status: 'ACTIVE' },
      })
    );
  });

  it('a view-only finance tick opens the supplier list and refuses a valid payment command before looking up its invoice', async () => {
    const api = deps.router.createCaller(contextFor(readOnlyAdministrator));
    await expect(api.list({ branchId })).resolves.toBeDefined();
    await expect(
      api.pay({
        branchId,
        invoiceId: id('missing'),
        commandKey: id('readonlypay'),
        reference: id('readonlyref'),
        amountMinor: 100,
        paidAt: new Date().toISOString(),
        fundingAccount: 'BANK',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Finance permission is required.' });
  });

  const originalScenario = {
    roleKey: 'custom finance',
    maker: candidates.find((person) => person.key === 'owner_no_counter')!,
    signer: candidates.find((person) => person.key === 'owner_counter')!,
    branch: branchId,
  };
  const testId = id;
  describe.each([
    originalScenario,
    ...financeScenarios,
    {
      roleKey: 'employee Finance',
      maker: employeeJobMaker,
      signer: originalScenario.signer,
      branch: employeeJobBranch,
    },
  ])('$roleKey', ({ roleKey, maker, signer: otherSigner, branch: branchId }) => {
    const id = (label: string) => testId(`${roleKey.replaceAll(' ', '-')}_${label}`);
    it('reads, pays, offsets and reverses a supplier invoice through the AP procedures', async () => {
      type Caller = ReturnType<typeof callerFor>;
      const checked = <T>(
        access: 'read' | 'manage',
        call: (api: Caller) => Promise<T>,
        signer?: Candidate
      ) => checkFinance((ctx) => call(deps.router.createCaller(ctx)), signer ?? maker, access);
      const amountMinor = 500;
      const reason = 'Duplicate';
      const invoice = await checked('manage', (api) =>
        api.record({
          branchId,
          createKey: id('record'),
          reference: id('bill'),
          payeeName: `Test supplier ${roleKey}`,
          supplierInvoiceRef: id('supplier-invoice'),
          invoiceDate: day(-5),
          dueDate: day(-1),
          amountMinor: 5_000,
          currency: 'PKR',
          description: 'Supplies',
          evidenceReference: 'Slip',
        })
      );
      const invoiceId = invoice.id;
      await checked('read', (api) => api.list({ branchId }));
      await checked('read', (api) => api.aging({ branchId, asOf: day(0) }));
      await checked('read', (api) => api.payablesDrafts({ branchId, asOf: day(0) }));
      await checked('read', (api) => api.creditSetOffs({ branchId }));
      await checked('read', (api) => api.reversalAccess({ branchId }));
      const matches = await checked('read', (api) =>
        api.reversalSearch({ branchId, reference: invoice.reference })
      );
      expect(matches.invoices.map((row) => row.id)).toContain(invoiceId);
      const supplierCreditId = await inTenant(async (db) => {
        const supplier = await db.pharmacySupplier.create({
          data: { organizationId, name: `Test supplier ${roleKey}` },
        });
        const credit = await db.pharmacySupplierCredit.create({
          data: {
            organizationId,
            branchId,
            supplierId: supplier.id,
            reference: id('credit'),
            amountMinor,
            receivedAt: new Date(),
            recordedByUserId: recorderId,
          },
        });
        return credit.id;
      });
      const request = (key: string) =>
        checked('manage', (api) =>
          api.requestCreditSetOff({
            branchId,
            invoiceId,
            supplierCreditId,
            amountMinor,
            requestKey: id(key),
          })
        );
      const first = await request('request1');
      await checked(
        'manage',
        (api) =>
          api.rejectCreditSetOff({
            branchId,
            setOffId: first.id,
            decisionKey: id('reject'),
            reason,
          }),
        otherSigner
      );
      const second = await request('request2');
      await checked(
        'manage',
        (api) =>
          api.approveCreditSetOff({
            branchId,
            setOffId: second.id,
            decisionKey: id('approve'),
            pin: PIN,
          }),
        otherSigner
      );
      await checked(
        'manage',
        (api) =>
          api.reverseCreditSetOff({
            branchId,
            setOffId: second.id,
            commandKey: id('undo'),
            reason,
            pin: PIN,
          }),
        otherSigner
      );
      const payment = await checked(
        'manage',
        (api) =>
          api.pay({
            branchId,
            invoiceId,
            commandKey: id('pay'),
            reference: id('payment'),
            amountMinor,
            paidAt: new Date().toISOString(),
            fundingAccount: 'BANK',
            ...(maker.role === 'ADMIN' ? { pin: PIN } : {}),
          }),
        maker.role === 'ADMIN' ? maker : employeeJobPayer
      );
      await checked(
        'manage',
        (api) =>
          api.reverseSettlement({
            branchId,
            settlementId: payment.id,
            commandKey: id('reversepay'),
            reason,
            pin: PIN,
          }),
        otherSigner
      );
      const reversed = await checked(
        'manage',
        (api) =>
          api.reverseInvoice({
            branchId,
            invoiceId,
            commandKey: id('reversebill'),
            reason,
            pin: PIN,
          }),
        otherSigner
      );
      expect(reversed.status).toBe('REVERSED');
    }, 60_000);

    it('reads, drafts, cancels, posts and reverses through the general journal procedures', async () => {
      const { pharmacyGeneralJournalRouter: router } =
        await import('@/server/routers/pharmacy-general-journal');
      const checked = <T>(
        access: 'read' | 'manage',
        call: (api: ReturnType<typeof router.createCaller>) => Promise<T>
      ) => checkFinance((ctx) => call(router.createCaller(ctx)), maker, access);
      const reason = 'Rent accrual';
      const fields = {
        branchId,
        reference: id('journal'),
        purpose: 'NONTRADE_OPERATING_ACCRUAL' as const,
        occurredAt: new Date().toISOString(),
        reason,
        evidenceReference: 'Lease',
        lines: [
          { accountCode: 'OPERATING_EXPENSE', side: 'DEBIT' as const, amountMinor: 200 },
          { accountCode: 'MANUAL_NONTRADE_ACCRUAL', side: 'CREDIT' as const, amountMinor: 200 },
        ],
      };
      await checked('read', (api) => api.catalog({ branchId }));
      const draft = await checked('manage', (api) =>
        api.createDraft({ ...fields, createKey: id('draft') })
      );
      await checked('read', (api) => api.list({ branchId }));
      await checked('read', (api) => api.get({ branchId, voucherId: draft.id }));
      const edit = await checked('manage', (api) =>
        api.updateDraft({
          ...fields,
          voucherId: draft.id,
          expectedVersion: draft.version,
          reason: 'Updated accrual',
        })
      );
      await checked('manage', (api) =>
        api.cancelDraft({ branchId, voucherId: draft.id, expectedVersion: edit.version, reason })
      );
      const next = await checked('manage', (api) =>
        api.createDraft({ ...fields, reference: id('nextjournal'), createKey: id('nextdraft') })
      );
      await checked('manage', (api) =>
        api.post({
          branchId,
          voucherId: next.id,
          expectedVersion: next.version,
          commandKey: id('postjournal'),
        })
      );
      expect(
        await inTenant((db) =>
          db.auditLog.count({
            where: {
              organizationId,
              actorId: userId(maker),
              action: 'pharmacyGeneralJournal.post',
              outcome: 'SUCCESS',
              targetId: next.id,
            },
          })
        )
      ).toBe(1);
      const reversal = await checked('manage', (api) =>
        api.reverse({
          branchId,
          voucherId: next.id,
          commandKey: id('reversejournal'),
          at: new Date().toISOString(),
          reason,
        })
      );
      expect(reversal.status).toBe('REVERSED');
    }, 60_000);

    it('reads statements and executes the bookkeeping procedures with their other gates intact', async () => {
      const { pharmacyFinanceRouter: router } = await import('@/server/routers/pharmacy-finance');
      const checked = <T>(
        access: 'read' | 'manage',
        call: (api: ReturnType<typeof router.createCaller>) => Promise<T>
      ) => checkFinance((ctx) => call(router.createCaller(ctx)), maker, access);
      const at = new Date();
      const from = new Date(at.getTime() - 86_400_000);
      const amountMinor = 100;
      await checked('read', (api) => api.workspace({ branchId }));
      await checked('read', (api) =>
        api.financialStatements({ branchId, from: from.toISOString(), to: at.toISOString() })
      );
      const draft = await checked('manage', (api) =>
        api.post({
          branchId,
          reference: id('bpay'),
          kind: 'SUPPLIER_PAYMENT',
          amountMinor,
          occurredAt: at,
          idempotencyKey: id('bpost'),
        })
      );
      expect(draft.status).toBe('PENDING');
      const command = { branchId, draftId: draft.id };
      const makerApi = router.createCaller(contextFor(maker));
      if (maker.role !== 'ADMIN')
        await expect(makerApi.postSupplierPaymentDraft(command)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Someone else must post a payment you recorded.',
        });
      const payer = maker.role === 'ADMIN' ? maker : employeeJobPayer;
      const pay = () =>
        router.createCaller(contextFor(payer)).postSupplierPaymentDraft({
          ...command,
          ...(payer.role === 'ADMIN' ? { pin: PIN } : {}),
        });
      const txn = await pay();
      expect(txn.status).toBe('POSTED');
      expect((await pay()).journalEntryId).toBe(txn.journalEntryId);
      const { journalEntryLookupRouter } = await import('./journal-entry-lookup');
      const entry = await checkFinance(
        (ctx) =>
          journalEntryLookupRouter.createCaller(ctx).lookup({
            branchId,
            entryId: txn.journalEntryId!,
            from: from.toISOString(),
            to: new Date(at.getTime() + 86_400_000).toISOString(),
          }),
        maker,
        'read'
      );
      expect(entry.status).toBe('FOUND');
      const bank = await checked('manage', (api) =>
        api.importBankLine({
          branchId,
          statementRef: id('line'),
          lineReference: id('bank'),
          bookedAt: at,
          amountMinor: -amountMinor,
          description: 'Supplier payment',
        })
      );
      await checked('manage', (api) =>
        api.reconcile({ branchId, statementLineId: bank.id, transactionId: txn.id, amountMinor })
      );
      await checked('manage', (api) =>
        api.reverse({
          branchId,
          transactionId: txn.id,
          at,
          idempotencyKey: id('breverse'),
          reason: 'Duplicate',
        })
      );
      const period = await checked('manage', (api) =>
        api.closePeriod({ branchId, startsAt: from, endsAt: at })
      );
      // Reopening is a separate administrator job, including when the employee closed the period.
      const reopener = maker.role === 'ADMIN' ? maker : otherSigner;
      await checkFinance(
        (ctx) =>
          router
            .createCaller(ctx)
            .reopenPeriod({ branchId, periodId: period.id, reason: 'Review' }),
        reopener,
        'manage'
      );
      const tender = await inTenant(async (db) => {
        const sale = await db.pharmacySale.create({
          data: { organizationId, branchId, createdByUserId: recorderId },
        });
        return db.pharmacyTender.create({
          data: {
            organizationId,
            branchId,
            saleId: sale.id,
            type: 'BANK_TRANSFER',
            businessDate: at,
            actorId: recorderId,
            deviceId: id('device'),
            amountMinor,
          },
        });
      });
      await checked('manage', (api) =>
        api.createSettlementBatch({
          branchId,
          reference: id('batch'),
          provider: 'Test Bank',
          tenderType: 'BANK_TRANSFER',
          businessDate: at,
          tenderIds: [tender.id],
        })
      );
      await checkFinance(
        (ctx) =>
          router.createCaller(ctx).publishTaxProfile({
            branchId,
            name: 'Test tax',
            effectiveFrom: at,
            approvalReference: id('taxapproval'),
            idempotencyKey: id('tax'),
            rules: [
              { productClass: 'FRONT_SHOP', pctHsCode: '1234', priceMode: 'EXCLUSIVE', rate: '0' },
            ],
          }),
        reopener,
        'manage'
      );
    }, 60_000);
  });
});

describeDb('DEV-1034 employee finance jobs at an admitted branch', () => {
  it('records and pays a supplier bill and reads the branch ledger through the pharmacy routers', async () => {
    const api = callerFor(financeEmployee);
    const invoice = await api.record({
      branchId,
      createKey: id('employee-bill'),
      reference: id('employee-bill'),
      payeeName: 'Synthetic supplier',
      supplierInvoiceRef: id('invoice'),
      invoiceDate: day(-2),
      dueDate: day(1),
      amountMinor: 2000,
      currency: 'PKR',
      description: 'Office supplies',
      evidenceReference: 'Slip',
    });
    const command = {
      branchId,
      invoiceId: invoice.id,
      commandKey: id('employee-payment'),
      reference: id('employee-payment'),
      amountMinor: 1000,
      paidAt: new Date().toISOString(),
      fundingAccount: 'BANK' as const,
    };
    await expect(api.pay(command)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Someone else must post a payment you recorded.',
    });
    const payer = callerFor(financePayer);
    const payment = await payer.pay(command);
    expect((await payer.pay(command)).id).toBe(payment.id);
    expect(payment.invoiceId).toBe(invoice.id);
    const { pharmacyFinanceRouter } = await import('@/server/routers/pharmacy-finance');
    const finance = pharmacyFinanceRouter.createCaller(contextFor(financeEmployee));
    const report = await finance.financialStatements({
      branchId,
      from: day(-3) + 'T00:00:00Z',
      to: day(2) + 'T00:00:00Z',
    });
    expect(report.scope).toEqual({ organizationId, branchId });
    expect(
      (await finance.workspace({ branchId })).transactions.some(
        (row) => row.id === payment.transactionId
      )
    ).toBe(true);
    await expect(api.list({ branchId: otherBranchId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Branch is outside your finance scope.',
    });
    await expect(
      finance.reopenPeriod({ branchId, periodId: id('locked'), reason: 'Review' })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Administrator access is required to reopen a locked period.',
    });
  });
  it('leaves a new business supplier limit unset and defaults petty cash to 5,000 rupees', async () => {
    const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
    expect(
      await withTenantDb(otherOrganizationId, (db) =>
        db.organization.findUniqueOrThrow({
          where: { id: otherOrganizationId },
          select: { supplierPaymentApprovalLimitMinor: true, pettyCashAllowanceMinor: true },
        })
      )
    ).toEqual({ supplierPaymentApprovalLimitMinor: null, pettyCashAllowanceMinor: 500_000 });
  });
  describe('supplier payment approval limit', () => {
    let pharmacyFinanceRouter: (typeof import('@/server/routers/pharmacy-finance'))['pharmacyFinanceRouter'];
    beforeAll(async () => {
      ({ pharmacyFinanceRouter } = await import('@/server/routers/pharmacy-finance'));
    });
    const api = (p: Candidate) => pharmacyFinanceRouter.createCaller(contextFor(p));
    const owner = candidates.find((person) => person.key === 'owner_counter')!;
    const set = (limitMinor: number | null) =>
      api(owner).setSupplierPaymentLimit({ branchId, limitMinor });
    const create = async (amountMinor: number, key: string) =>
      api(financeEmployee).post({
        branchId,
        reference: id(key),
        counterpartyName: id(key + '-payee'),
        kind: 'SUPPLIER_PAYMENT',
        amountMinor,
        occurredAt: new Date(),
        idempotencyKey: id(key),
      });
    const pay = (draftId: string, approval: { pin?: string; approverEmail?: string } = {}) =>
      api(financePayer).postSupplierPaymentDraft({ branchId, draftId, ...approval });

    afterEach(async () => {
      await api(owner).setSupplierPaymentLimit({
        branchId,
        limitMinor: null,
        pettyCashAllowanceMinor: 0,
      });
    });

    const recordBill = (key: string) =>
      callerFor(financeEmployee).record({
        branchId,
        createKey: id(key),
        reference: id(key),
        payeeName: id(key + '-payee'),
        supplierInvoiceRef: id(key + '-invoice'),
        invoiceDate: day(-1),
        dueDate: day(1),
        amountMinor: 3000,
        currency: 'PKR',
        description: 'Supplies',
        evidenceReference: 'Slip',
      });
    const billPayment = (invoiceId: string, amountMinor: number, key: string) => ({
      branchId,
      invoiceId,
      amountMinor,
      commandKey: id(key),
      reference: id(key),
      fundingAccount: 'BANK' as const,
      paidAt: new Date().toISOString(),
    });
    const apPaymentRows = (command: ReturnType<typeof billPayment>) =>
      inTenant(async (db) => ({
        settlements: await db.pharmacyApInvoiceSettlement.findMany({
          where: { organizationId, branchId, invoiceId: command.invoiceId },
          select: { id: true, amountMinor: true, transactionId: true },
        }),
        transactions: await db.pharmacyBookkeepingTransaction.findMany({
          where: { organizationId, branchId, reference: command.reference },
          select: { id: true, status: true, journalEntryId: true },
        }),
        journals: await db.financeJournalEntry.findMany({
          where: {
            organizationId,
            branchId,
            sourceKind: 'PHARMACY_BOOKKEEPING_TRANSACTION',
            idempotencyKey: `bookkeeping:ap-invoice-payment:${command.commandKey}`,
          },
          select: { id: true, actorId: true },
        }),
        approvals: await db.auditLog.findMany({
          where: {
            organizationId,
            action: 'pharmacyApInvoices.pay.approved',
            outcome: 'SUCCESS',
            metadata: { path: ['reference'], equals: command.reference },
          },
          select: { actorId: true, metadata: true },
        }),
      }));
    const emptyApPayment = { settlements: [], transactions: [], journals: [], approvals: [] };

    it('finds a backdated pending payment outside the recent 50 only by its exact branch-scoped reference', async () => {
      const recentAt = new Date('2026-11-01T12:00:00Z');
      const occurredAt = new Date('2026-10-01T12:00:00Z');
      const draft = await api(financeEmployee).post({
        branchId,
        reference: id('backdated-draft'),
        counterpartyName: 'Synthetic supplier',
        kind: 'SUPPLIER_PAYMENT',
        amountMinor: 100,
        occurredAt,
        idempotencyKey: id('backdated-key'),
      });
      expect(draft.status).toBe('PENDING');
      await inTenant((db) =>
        db.pharmacyBookkeepingTransaction.createMany({
          data: Array.from({ length: 51 }, (_, i) => ({
            organizationId,
            branchId,
            reference: id(`newer-${i}`),
            kind: 'CUSTOMER_RECEIPT',
            status: 'CANCELLED',
            amountMinor: 100,
            occurredAt: new Date(recentAt.getTime() + i * 60_000),
            idempotencyKey: id(`newer-${i}`),
            createdByUserId: userId(financeEmployee),
          })),
        })
      );
      const hidden = [
        { org: organizationId, branch: otherBranchId, ref: id('branch-only-draft') },
        { org: otherOrganizationId, branch: id('branch_b'), ref: id('tenant-only-draft') },
      ];
      for (const { org, branch, ref } of hidden) {
        await deps.withTenantDb(org, (db) =>
          db.pharmacyBookkeepingTransaction.create({
            data: {
              organizationId: org,
              branchId: branch,
              reference: ref,
              kind: 'SUPPLIER_PAYMENT',
              status: 'PENDING',
              amountMinor: 100,
              occurredAt,
              idempotencyKey: ref,
              createdByUserId: userId(financeEmployee),
              supplierDraftFunding: 'BANK',
            },
          })
        );
      }
      const payer = api(financePayer);
      const recent = await payer.workspace({ branchId });
      expect(recent.transactions).toHaveLength(50);
      expect(recent.transactions.map((transaction) => transaction.id)).not.toContain(draft.id);
      const find = (draftReference: string) => payer.workspace({ branchId, draftReference });
      const found = await find(draft.reference);
      expect(found.transactions.map((row) => row.id).sort()).toEqual(
        recent.transactions.map((row) => row.id).sort()
      );
      expect(found.pendingDraft).toMatchObject({ id: draft.id, status: 'PENDING' });
      for (const ref of [draft.reference.slice(1), ...hidden.map(({ ref }) => ref)]) {
        expect((await find(ref)).pendingDraft).toBeNull();
      }
      await expect(
        payer.workspace({ branchId: otherBranchId, draftReference: hidden[0].ref })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const posted = await pay(found.pendingDraft!.id);
      expect(posted).toMatchObject({ status: 'POSTED', id: draft.id });
      expect((await find(draft.reference)).pendingDraft).toBeNull();
      expect(
        await inTenant((db) =>
          db.financeJournalEntry.count({
            where: { organizationId, branchId, sourceId: draft.id },
          })
        )
      ).toBe(1);
    });

    it('restricts changes to administrators and audits the previous and new amount', async () => {
      await expect(
        api(financeEmployee).setSupplierPaymentLimit({ branchId, limitMinor: 100 })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Only an administrator can change the supplier payment approval limit.',
      });

      await set(null);
      await set(100);
      expect(
        await inTenant((db) =>
          db.auditLog.findFirst({
            where: {
              organizationId,
              actorId: userId(owner),
              action: 'pharmacyFinance.setSupplierPaymentLimit',
            },
            orderBy: { createdAt: 'desc' },
          })
        )
      ).toMatchObject({ metadata: { previousLimitMinor: null, limitMinor: 100 } });
    });

    it.each([
      { label: 'unset', limit: null, amount: 101 },
      { label: 'below', limit: 100, amount: 99 },
      { label: 'at', limit: 100, amount: 100 },
    ])(
      'permits independent direct and invoice payments with the amount $label the limit',
      async ({ label, limit, amount }) => {
        await set(limit);
        expect((await pay((await create(amount, 'draft-' + label)).id)).status).toBe('POSTED');
        const invoice = await recordBill('limit-bill-' + label);
        await expect(
          callerFor(financePayer).pay(billPayment(invoice.id, amount, 'ap-' + label))
        ).resolves.toMatchObject({
          amountMinor: amount,
        });
      }
    );

    it('requires administrator approval for an above-limit invoice payment and recognizes its replay', async () => {
      await set(100);
      const invoice = await recordBill('above-limit-bill');
      const ap = callerFor(financePayer);
      const above = billPayment(invoice.id, 101, 'ap-above');
      await expect(ap.pay(above)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Enter the approving administrator’s PIN or authenticator code.',
      });
      const approved = await ap.pay({
        ...above,
        approverEmail: userId(owner) + '@ap-approvers.test',
        pin: PIN,
      });
      expect((await ap.pay(above)).id).toBe(approved.id);
    });

    it('posts an above-limit owner payment without a credential and audits it as self-approved', async () => {
      await set(100);
      const bill = await recordBill('owner-above-limit-bill');
      const command = billPayment(bill.id, 101, 'ap-owner-over-limit');
      const payment = await callerFor(owner).pay(command);
      expect((await callerFor(owner).pay(command)).id).toBe(payment.id);
      const rows = await apPaymentRows(command);
      expect(rows.settlements).toEqual([
        { id: payment.id, amountMinor: 101, transactionId: payment.transactionId },
      ]);
      expect(rows.journals).toEqual([
        { id: rows.transactions[0]?.journalEntryId, actorId: userId(owner) },
      ]);
      expect(rows.approvals).toEqual([
        {
          actorId: userId(owner),
          metadata: expect.objectContaining({
            approverId: userId(owner),
            recordedBy: userId(financeEmployee),
            selfApproved: true,
            aboveLimit: true,
          }),
        },
      ]);

      const draft = await create(101, 'owner-above-limit-direct');
      const direct = { branchId, draftId: draft.id };
      expect((await api(owner).postSupplierPaymentDraft(direct)).status).toBe('POSTED');
      expect((await api(owner).postSupplierPaymentDraft(direct)).id).toBe(draft.id);
      const directApprovals = await inTenant((db) =>
        db.auditLog.findMany({
          where: {
            organizationId,
            action: 'pharmacyFinance.postSupplierPaymentDraft.approved',
            outcome: 'SUCCESS',
            metadata: { path: ['reference'], equals: draft.reference },
          },
          select: { actorId: true, metadata: true },
        })
      );
      expect(directApprovals).toEqual([
        {
          actorId: userId(owner),
          metadata: expect.objectContaining({
            approverId: userId(owner),
            selfApproved: true,
            aboveLimit: true,
          }),
        },
      ]);
    });

    it('refuses an above-limit non-administrator payment without approval and posts nothing', async () => {
      await set(100);
      const bill = await recordBill('refused-above-limit-bill');
      const command = billPayment(bill.id, 101, 'ap-refused-above-limit');
      await expect(callerFor(financePayer).pay(command)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Enter the approving administrator’s PIN or authenticator code.',
      });
      expect(await apPaymentRows(command)).toEqual(emptyApPayment);
    });

    it('posts an approved above-limit non-administrator payment once and names the approver', async () => {
      await set(100);
      const bill = await recordBill('approved-above-limit-bill');
      const command = billPayment(bill.id, 101, 'ap-approved-above-limit');
      const payer = callerFor(financePayer);
      const payment = await payer.pay({
        ...command,
        approverEmail: userId(owner) + '@ap-approvers.test',
        pin: PIN,
      });
      expect((await payer.pay(command)).id).toBe(payment.id);
      const rows = await apPaymentRows(command);
      expect(rows.settlements).toEqual([
        { id: payment.id, amountMinor: 101, transactionId: payment.transactionId },
      ]);
      expect(rows.transactions).toEqual([
        { id: payment.transactionId, status: 'POSTED', journalEntryId: expect.any(String) },
      ]);
      expect(rows.journals).toEqual([
        { id: rows.transactions[0].journalEntryId, actorId: userId(financePayer) },
      ]);
      expect(rows.approvals).toEqual([
        {
          actorId: userId(financePayer),
          metadata: expect.objectContaining({ approverId: userId(owner), selfApproved: false }),
        },
      ]);
    });

    it('refuses the payer’s own credential and a valid administrator credential from another branch', async () => {
      await set(100);
      const bill = await recordBill('branch-approval-bill');
      const command = billPayment(bill.id, 101, 'ap-branch-approval');
      const payer = callerFor(financePayerWithPin);
      const otherBranchAdmin = candidates.find((person) => person.key === 'owner_other_branch')!;
      for (const person of [financePayerWithPin, otherBranchAdmin]) {
        await expect(
          payer.pay({ ...command, approverEmail: userId(person) + '@ap-approvers.test', pin: PIN })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Enter the approving administrator’s PIN or authenticator code.',
        });
        expect(await apPaymentRows(command)).toEqual(emptyApPayment);
      }
    });

    it.each([false, true])(
      'keeps the daily total when the payee acquires a new supplier ID (previously linked: %s)',
      async (previouslyLinked) => {
        await set(100);
        const name = id('directory-transition-' + previouslyLinked);
        const draft = (reference: string) =>
          api(financeEmployee).post({
            branchId,
            kind: 'SUPPLIER_PAYMENT',
            counterpartyName: name,
            amountMinor: 60,
            occurredAt: new Date(),
            reference: id(reference),
            idempotencyKey: id(reference),
          });
        const supplier = () =>
          inTenant((db) => db.pharmacySupplier.create({ data: { organizationId, name } }));
        const firstSupplier = previouslyLinked ? await supplier() : null;
        const first = await draft('directory-first-' + previouslyLinked);
        expect(first.outflowSupplierId).toBe(firstSupplier?.id ?? null);
        expect((await pay(first.id)).status).toBe('POSTED');
        // A second supplier can take the old trading name after a directory rename.
        if (firstSupplier)
          await inTenant((db) =>
            db.pharmacySupplier.update({
              where: { id: firstSupplier.id },
              data: { name: name + ' Distribution' },
            })
          );
        const newSupplier = await supplier();
        const next = await draft('directory-second-' + previouslyLinked);
        expect(next.outflowSupplierId).toBe(newSupplier.id);
        expect(next.outflowSupplierId).not.toBe(first.outflowSupplierId);
        await expect(pay(next.id)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Enter the approving administrator’s PIN or authenticator code.',
        });
      }
    );
    it('serializes concurrent postings for one supplier across admitted branches and directory name changes', async () => {
      await set(100);
      const supplier = await inTenant((db) =>
        db.pharmacySupplier.create({ data: { organizationId, name: id('supplier-first') } })
      );
      const createAt = (maker: Candidate, branch: string, name: string, key: string) =>
        api(maker).post({
          branchId: branch,
          kind: 'VOUCHER',
          reference: id(key),
          idempotencyKey: id(key),
          counterpartyName: name,
          amountMinor: 51,
          occurredAt: new Date(),
        });
      const first = await createAt(financeEmployee, branchId, supplier.name, 'parallel-first');
      const renamed = await inTenant((db) =>
        db.pharmacySupplier.update({
          where: { id: supplier.id },
          data: { name: id('supplier-second') },
        })
      );
      const second = await createAt(
        employeeJobMaker,
        employeeJobBranch,
        renamed.name,
        'parallel-second'
      );
      expect([first.outflowSupplierId, second.outflowSupplierId]).toEqual([
        supplier.id,
        supplier.id,
      ]);
      const results = await Promise.allSettled([
        pay(first.id),
        api(employeeJobPayer).postSupplierPaymentDraft({
          branchId: employeeJobBranch,
          draftId: second.id,
        }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toEqual([
        {
          status: 'rejected',
          reason: expect.objectContaining({
            code: 'FORBIDDEN',
            message: 'Enter the approving administrator’s PIN or authenticator code.',
          }),
        },
      ]);
    });
    it('starts a new payee total at the local branch day end', async () => {
      await set(100);
      const testDay = day(10);
      await inTenant(async (db) => {
        await db.organization.update({
          where: { id: organizationId },
          data: { timezone: 'Asia/Karachi' },
        });
        await db.pharmacyBranch.update({
          where: { id: branchId },
          data: {
            businessDayEndsAtHistory: [
              { from: day(8), hour: 4 },
              { from: day(13), hour: 0 },
            ],
          },
        });
      });
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // Karachi midnight is 19:00 UTC. The configured 04:00 boundary is 23:00 UTC.
        vi.setSystemTime(new Date(testDay + 'T18:45:00.000Z'));
        const entry = async (key: string, amountMinor: number) =>
          api(financeEmployee).post({
            branchId,
            kind: 'EXPENSE',
            reference: id(key),
            counterpartyName: id('boundary-payee'),
            occurredAt: new Date(),
            idempotencyKey: id(key),
            amountMinor,
          });
        const first = await entry('boundary-1', 90);
        expect((await pay(first.id)).status).toBe('POSTED');
        vi.setSystemTime(new Date(testDay + 'T22:59:59.999Z'));
        const next = await entry('boundary-2', 11);
        await expect(pay(next.id)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Enter the approving administrator’s PIN or authenticator code.',
        });
        vi.setSystemTime(new Date(testDay + 'T23:00:00.000Z'));
        expect(await pay(next.id)).toMatchObject({
          status: 'POSTED',
          postedAt: new Date(testDay + 'T23:00:00.000Z'),
        });
      } finally {
        vi.useRealTimers();
        await inTenant(async (db) => {
          await db.organization.update({
            where: { id: organizationId },
            data: { timezone: 'UTC' },
          });
        });
      }
    });
    it('allows only small domestic expenses and petty cash under the daily limit to post immediately', async () => {
      const settings = { branchId, limitMinor: 100, pettyCashAllowanceMinor: 50 };
      await expect(api(financeEmployee).setSupplierPaymentLimit(settings)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await api(owner).setSupplierPaymentLimit(settings);
      const post = (
        kind: 'EXPENSE' | 'PETTY_CASH' | 'SUPPLIER_PAYMENT' | 'VOUCHER' | 'CHEQUE',
        amountMinor: number,
        key: string,
        currency: 'PKR' | 'USD' = 'PKR'
      ) =>
        api(financeEmployee).post({
          branchId,
          kind,
          amountMinor,
          currency,
          occurredAt: new Date(),
          reference: id(key),
          idempotencyKey: id(key),
          counterpartyName: id('petty-payee'),
          ...(kind === 'CHEQUE' ? { chequeNumber: '44' } : {}),
        });
      expect((await post('EXPENSE', 49, 'petty-below')).status).toBe('POSTED');
      expect((await post('PETTY_CASH', 1, 'petty-at')).status).toBe('POSTED');
      expect((await post('EXPENSE', 51, 'petty-over')).status).toBe('PENDING');
      expect((await post('EXPENSE', 2, 'petty-total')).status).toBe('PENDING');
      expect((await post('EXPENSE', 1, 'petty-fx', 'USD')).status).toBe('PENDING');
      for (const kind of ['SUPPLIER_PAYMENT', 'VOUCHER', 'CHEQUE'] as const)
        expect((await post(kind, 1, 'petty-' + kind)).status).toBe('PENDING');
      expect(
        await inTenant((db) =>
          db.auditLog.findFirst({
            where: {
              organizationId,
              action: 'pharmacyFinance.setSupplierPaymentLimit',
              actorId: userId(owner),
            },
            orderBy: { createdAt: 'desc' },
          })
        )
      ).toMatchObject({
        metadata: { previousPettyCashAllowanceMinor: 0, pettyCashAllowanceMinor: 50 },
      });
    });

    it('shares one daily allowance across concurrent expense kinds for the same recorder and branch', async () => {
      const branch = employeeJobBranch;
      await api(owner).setSupplierPaymentLimit({
        branchId: branch,
        limitMinor: null,
        pettyCashAllowanceMinor: 100,
      });
      const post = (who: Candidate, kind: 'EXPENSE' | 'PETTY_CASH', label: string) =>
        api(who).post({
          branchId: branch,
          kind,
          amountMinor: 60,
          occurredAt: new Date(),
          counterpartyName: id(label),
          reference: id(label),
          idempotencyKey: id(label),
        });
      const entries = await Promise.all([
        post(employeeJobMaker, 'EXPENSE', 'parallel-cash-1'),
        post(employeeJobMaker, 'PETTY_CASH', 'parallel-cash-2'),
      ]);
      expect(entries.map((t) => t.status).sort()).toEqual(['PENDING', 'POSTED']);
      const pending = entries.find((t) => t.status === 'PENDING')!;
      await expect(
        api(employeeJobMaker).postSupplierPaymentDraft({ branchId: branch, draftId: pending.id })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Someone else must post a payment you recorded.',
      });
      expect(
        (
          await api(employeeJobPayer).postSupplierPaymentDraft({
            branchId: branch,
            draftId: pending.id,
          })
        ).status
      ).toBe('POSTED');
      expect((await post(employeeJobPayer, 'EXPENSE', 'parallel-cash-3')).status).toBe('POSTED');
    });

    it('permits the maker or administrator to cancel a pending draft exactly once', async () => {
      for (const person of [financeEmployee, owner]) {
        const draft = await create(12, 'cancel-' + person.key);
        const command = { branchId, draftId: draft.id };
        await expect(api(financePayer).cancelOutflowDraft(command)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect((await api(person).cancelOutflowDraft(command)).status).toBe('CANCELLED');
        expect((await api(person).cancelOutflowDraft(command)).status).toBe('CANCELLED');
        await expect(pay(draft.id)).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'INVALID_STATE',
        });
        expect(
          await inTenant((db) =>
            db.auditLog.count({
              where: {
                organizationId,
                actorId: userId(person),
                action: 'pharmacyFinance.cancelOutflowDraft',
                targetId: draft.id,
              },
            })
          )
        ).toBe(1);
      }
    });

    it('keeps the recorder immutable on a bookkeeping row', async () => {
      const draft = await create(100, 'fixed-recorder');
      await expect(
        inTenant((db) =>
          db.pharmacyBookkeepingTransaction.update({
            where: { id: draft.id },
            data: { createdByUserId: userId(financePayer) },
          })
        )
      ).rejects.toThrow(/bookkeeping recorder is immutable/);
      expect(
        await inTenant((db) =>
          db.pharmacyBookkeepingTransaction.findUniqueOrThrow({ where: { id: draft.id } })
        )
      ).toMatchObject({ createdByUserId: userId(financeEmployee) });
    });
    it('requires the recording administrator’s own fresh PIN and audits self-approval', async () => {
      const draft = await api(owner).post({
        branchId,
        kind: 'VOUCHER',
        reference: id('own'),
        occurredAt: new Date(),
        amountMinor: 9,
        idempotencyKey: id('own'),
      });
      const command = { branchId, draftId: draft.id };
      for (const pin of [undefined, '1111'])
        await expect(
          api(owner).postSupplierPaymentDraft({ ...command, pin })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Enter the approving administrator’s PIN or authenticator code.',
        });
      expect((await api(owner).postSupplierPaymentDraft({ ...command, pin: PIN })).status).toBe(
        'POSTED'
      );
      expect(
        await inTenant((db) =>
          db.auditLog.findFirst({
            where: {
              organizationId,
              action: 'pharmacyFinance.postSupplierPaymentDraft.approved',
              actorId: userId(owner),
            },
            orderBy: { createdAt: 'desc' },
          })
        )
      ).toMatchObject({
        metadata: { selfApproval: true, recordedBy: userId(owner), approverId: userId(owner) },
      });
    });
    it('lets the recording administrator pay an AP invoice without a credential and audits self-approval once', async () => {
      const ap = callerFor(owner);
      const invoice = await ap.record({
        branchId,
        createKey: id('admin-bill'),
        reference: id('admin-bill'),
        payeeName: id('admin-supplier'),
        supplierInvoiceRef: id('admin-invoice'),
        invoiceDate: day(-1),
        dueDate: day(1),
        amountMinor: 80,
        currency: 'PKR',
        description: 'Supplies',
        evidenceReference: 'Slip',
      });
      const command = billPayment(invoice.id, 60, 'owner-ap');
      const paid = await ap.pay(command);
      expect((await ap.pay(command)).id).toBe(paid.id);
      const approvals = await inTenant((db) =>
        db.auditLog.findMany({
          where: {
            organizationId,
            actorId: userId(owner),
            action: 'pharmacyApInvoices.pay.approved',
            metadata: { path: ['reference'], equals: command.reference },
          },
        })
      );
      expect(approvals).toHaveLength(1);
      expect(approvals[0].metadata).toMatchObject({
        selfApproval: true,
        selfApproved: true,
        approverId: userId(owner),
        recordedBy: userId(owner),
      });
    });
    it('accepts the enrolled administrator’s fresh authenticator without a staff PIN credential', async () => {
      const person = candidates.find((p) => p.key === 'owner_no_pin')!;
      const { encryptSecret } = await import('@/lib/secret-crypto');
      const { generateTotpSecret } = await import('@/lib/totp');
      const secret = generateTotpSecret();
      process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
      await inTenant(async (db) => {
        await db.approvalAuthenticator.create({
          data: {
            organizationId,
            userId: userId(person),
            encryptedSecret: encryptSecret(secret),
            enabledAt: new Date(),
          },
        });
        await db.organization.update({
          where: { id: organizationId },
          data: { requireApprovalAuthenticator: true },
        });
      });
      try {
        await set(10);
        const record = (key: string) =>
          api(financePayer).post({
            branchId,
            kind: 'SUPPLIER_PAYMENT',
            amountMinor: 11,
            reference: id(key),
            idempotencyKey: id(key),
            occurredAt: new Date(),
          });
        const draft = await record('auth-only');
        const credentials = {
          approverEmail: userId(person) + '@ap-approvers.test',
          pin: codeAt(secret, new Date()),
        };
        expect(
          (
            await api(financeEmployee).postSupplierPaymentDraft({
              branchId,
              draftId: draft.id,
              ...credentials,
            })
          ).status
        ).toBe('POSTED');
        const other = await record('auth-replay');
        await expect(
          api(financeEmployee).postSupplierPaymentDraft({
            branchId,
            draftId: other.id,
            ...credentials,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      } finally {
        await inTenant((db) =>
          db.organization.update({
            where: { id: organizationId },
            data: { requireApprovalAuthenticator: false },
          })
        );
      }
    });
    it('requires fresh administrator approval for a foreign-currency payment even with no limit', async () => {
      await set(null);
      const draft = await api(financeEmployee).post({
        branchId,
        kind: 'EXPENSE',
        reference: id('fx'),
        occurredAt: new Date(),
        currency: 'USD',
        amountMinor: 1,
        idempotencyKey: id('fx'),
      });
      expect(draft.currency).toBe('USD');
      await expect(pay(draft.id)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Enter the approving administrator’s PIN or authenticator code.',
      });
      const approver = api(owner);
      await expect(
        approver.postSupplierPaymentDraft({ branchId, draftId: draft.id })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(
        (await approver.postSupplierPaymentDraft({ branchId, draftId: draft.id, pin: PIN })).status
      ).toBe('POSTED');
    });

    it('refuses control and format characters in submitted payee names', async () => {
      const notice = 'Remove invisible or control characters from the payee name.';
      for (const char of ['\u200B', '\u200C', '\u200D', '\u2060', '\u00AD', '\n']) {
        const name = 'Ali Traders' + char;
        await expect(
          api(financeEmployee).post({
            branchId,
            kind: 'VOUCHER',
            amountMinor: 90000,
            occurredAt: new Date(),
            idempotencyKey: id('bad-name'),
            reference: id('bad-name'),
            counterpartyName: name,
          })
        ).rejects.toThrow(notice);
        await expect(
          callerFor(financeEmployee).record({
            branchId,
            createKey: id('bad-ap'),
            reference: id('bad-ap'),
            payeeName: name,
            supplierInvoiceRef: id('bad-invoice'),
            invoiceDate: day(-1),
            dueDate: day(1),
            amountMinor: 90000,
            currency: 'PKR',
            description: 'Supplies',
            evidenceReference: 'Slip',
          })
        ).rejects.toThrow(notice);
      }
    });
    it.each(['\u200c', '\u200d'])(
      'accepts Arabic-script join controls and matches the spelling without them (%s)',
      async (joiner) => {
        await set(100);
        const suffix = joiner === '\u200c' ? 'اول' : 'دوم';
        const name = 'گل' + suffix;
        const reference = joiner === '\u200c' ? 'urdu-zwnj' : 'urdu-zwj';
        const invoice = await callerFor(financeEmployee).record({
          branchId,
          createKey: id(reference),
          reference: id(reference),
          payeeName: 'گ' + joiner + 'ل' + suffix,
          supplierInvoiceRef: id(reference),
          invoiceDate: day(-1),
          dueDate: day(1),
          amountMinor: 60,
          currency: 'PKR',
          description: 'Supplies',
          evidenceReference: 'Slip',
        });
        await callerFor(financePayer).pay(billPayment(invoice.id, 60, reference + '-ap'));
        const draft = await api(financeEmployee).post({
          branchId,
          kind: 'VOUCHER',
          counterpartyName: name,
          amountMinor: 50,
          occurredAt: new Date(),
          reference: id(reference),
          idempotencyKey: id(reference),
        });
        await expect(pay(draft.id)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Enter the approving administrator’s PIN or authenticator code.',
        });
      }
    );
    it('includes a historical free-text draft with invisible characters in the daily payee total', async () => {
      await set(100000);
      const first = await api(financeEmployee).post({
        branchId,
        kind: 'VOUCHER',
        amountMinor: 90000,
        occurredAt: new Date(),
        idempotencyKey: id('ali-first'),
        reference: id('ali-first'),
        counterpartyName: 'Ali Traders',
      });
      expect((await pay(first.id)).status).toBe('POSTED');
      const legacy = await inTenant((db) =>
        db.pharmacyBookkeepingTransaction.create({
          data: {
            organizationId,
            branchId,
            kind: 'VOUCHER',
            counterpartyName: 'Ali\u200B Tra-ders',
            amountMinor: 90000,
            occurredAt: new Date(),
            reference: id('ali-legacy'),
            idempotencyKey: id('ali-legacy'),
            supplierDraftFunding: 'BANK',
            createdByUserId: userId(financeEmployee),
          },
        })
      );
      await expect(pay(legacy.id)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Enter the approving administrator’s PIN or authenticator code.',
      });
    });
    it('combines an invoice and a direct outflow to the same normalized payee on the posting business day', async () => {
      await set(100);
      const invoice = await recordBill('split');
      const ap = callerFor(financePayer);
      await ap.pay(billPayment(invoice.id, 60, 'split-1'));
      const draft = await api(financeEmployee).post({
        branchId,
        kind: 'VOUCHER',
        reference: id('split'),
        occurredAt: new Date(day(-3)),
        amountMinor: 41,
        counterpartyName: invoice.payeeName.toUpperCase(),
        idempotencyKey: id('split-2'),
      });
      await expect(pay(draft.id)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Enter the approving administrator’s PIN or authenticator code.',
      });
    });

    it('requires verified administrator approval and audits an above-limit direct posting once', async () => {
      await set(100);
      const draft = await create(101, 'above-limit');
      await expect(pay(draft.id)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Enter the approving administrator’s PIN or authenticator code.',
      });
      await expect(
        pay(draft.id, { approverEmail: userId(financeEmployee) + '@ap-approvers.test', pin: PIN })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        pay(draft.id, { approverEmail: userId(owner) + '@ap-approvers.test', pin: '1111' })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Enter the approving administrator’s PIN or authenticator code.',
      });
      const credentials = { approverEmail: userId(owner) + '@ap-approvers.test', pin: PIN };
      expect((await pay(draft.id, credentials)).status).toBe('POSTED');
      expect((await pay(draft.id)).id).toBe(draft.id);
      const approvals = await inTenant((db) =>
        db.auditLog.findMany({
          where: {
            organizationId,
            action: 'pharmacyFinance.postSupplierPaymentDraft.approved',
            actorId: userId(financePayer),
          },
        })
      );
      expect(approvals).toHaveLength(1);
      expect(approvals[0]?.metadata).toMatchObject({
        approverId: userId(owner),
        amountMinor: 101,
        selfApproval: false,
      });
      expect(JSON.stringify(approvals[0]?.metadata)).not.toContain(PIN);
    });
    it.each(['VOUCHER', 'CHEQUE', 'EXPENSE', 'PETTY_CASH'] as const)(
      'records %s as a draft and verifies the maker, payer and administrator',
      async (kind) => {
        await set(null);
        const command = {
          branchId,
          reference: id(kind),
          kind,
          amountMinor: 101,
          occurredAt: new Date(),
          counterpartyName: id('payee-' + kind),
          idempotencyKey: id(kind),
          ...(kind === 'CHEQUE' ? { chequeNumber: '123', chequeDueAt: new Date() } : {}),
        };
        const draft = await api(financeEmployee).post(command);
        expect(draft.status).toBe('PENDING');
        expect((await api(financeEmployee).post(command)).id).toBe(draft.id);
        if (kind === 'CHEQUE')
          expect(draft).toMatchObject({
            chequeNumber: '123',
            chequeStatus: 'PDC',
            chequeDueAt: command.chequeDueAt,
          });
        await expect(
          api(financeEmployee).postSupplierPaymentDraft({ branchId, draftId: draft.id })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Someone else must post a payment you recorded.',
        });
        expect((await pay(draft.id)).status).toBe('POSTED');
        await set(100);
        const above = await api(financeEmployee).post({
          ...command,
          idempotencyKey: id('above-' + kind),
          reference: id('above-' + kind),
        });
        await expect(pay(above.id)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Enter the approving administrator’s PIN or authenticator code.',
        });
        expect(
          (await pay(above.id, { approverEmail: userId(owner) + '@ap-approvers.test', pin: PIN }))
            .status
        ).toBe('POSTED');
      }
    );
  });
  it('compares assigned branches for Finance and reserves the whole-business view for the owner', async () => {
    const { pharmacyReportsRouter } = await import('@/server/routers/pharmacy-reports');
    const reports = (person: Candidate) => {
      const ctx = contextFor(person);
      ctx.entitlements.enabledModules = PHARMACY_MODULES.map((module) => module.key);
      return pharmacyReportsRouter.createCaller(ctx);
    };
    const range = { from: day(-1), to: day(-1) };
    const assigned = [branchId, employeeJobBranch].sort();
    const employee = reports(comparisonEmployee);
    const result = await employee.branchComparison({ ...range, branchIds: assigned });
    expect(result.rows.map((row) => row.branchId).sort()).toEqual(assigned);
    for (const input of [
      { ...range, branchIds: [otherBranchId] },
      { ...range, dashboard: true as const },
    ])
      await expect(employee.branchComparison(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(reports(comparisonWithoutMoney).branchComparison(range)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const owner = candidates.find((candidate) => candidate.key === 'owner_counter')!;
    const all = await reports(owner).branchComparison({ ...range, dashboard: true });
    expect(all.rows.map((row) => row.branchId)).toEqual(
      expect.arrayContaining([...assigned, otherBranchId])
    );
  });
  it('reserves all five AP approval and reversal commands and refuses payment to a read-only employee', async () => {
    const api = callerFor(financeEmployee);
    expect((await api.reversalAccess({ branchId })).mayReverse).toBe(false);
    const denied = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
    const target = { branchId, setOffId: id('credit'), reason: 'Duplicate', pin: PIN };
    await expect(
      api.approveCreditSetOff({
        branchId,
        setOffId: target.setOffId,
        decisionKey: id('approve'),
        pin: PIN,
      })
    ).rejects.toMatchObject(denied);
    await expect(
      api.rejectCreditSetOff({
        branchId,
        setOffId: target.setOffId,
        decisionKey: id('reject'),
        reason: target.reason,
      })
    ).rejects.toMatchObject(denied);
    await expect(
      api.reverseCreditSetOff({ ...target, commandKey: id('reverse-credit') })
    ).rejects.toMatchObject(denied);
    await expect(
      api.reverseSettlement({
        branchId,
        settlementId: id('settlement'),
        commandKey: id('reverse-pay'),
        reason: target.reason,
        pin: PIN,
      })
    ).rejects.toMatchObject(denied);
    await expect(
      api.reverseInvoice({
        branchId,
        invoiceId: id('invoice'),
        commandKey: id('reverse-invoice'),
        reason: target.reason,
        pin: PIN,
      })
    ).rejects.toMatchObject(denied);
    const reader = callerFor(readOnlyEmployee);
    await expect(reader.list({ branchId })).resolves.toBeDefined();
    await expect(
      reader.pay({
        branchId,
        invoiceId: id('invoice'),
        commandKey: id('readonly-pay'),
        reference: 'Payment',
        amountMinor: 100,
        paidAt: new Date().toISOString(),
        fundingAccount: 'BANK',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Finance permission is required.' });
  });
  it('refuses staff, settings, catalogue, stock and counter actions to the Finance employee', async () => {
    const ctx = contextFor(financeEmployee);
    ctx.entitlements.enabledModules = PHARMACY_MODULES.map((module) => module.key);
    const { organizationAdminRouter } = await import('@/server/routers/organization-admin');
    const { pharmacyInventoryRouter } = await import('@/server/routers/pharmacy-inventory');
    const { pharmacyMedicineRouter } = await import('@/server/routers/pharmacy-medicine');
    const { pharmacySalesRouter } = await import('@/server/routers/pharmacy-sales');
    const organization = organizationAdminRouter.createCaller(ctx);
    const forbidden = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
    await expect(
      organization.updateMember({
        id: userId(financeEmployee),
        status: 'ACTIVE',
        role: 'EMPLOYEE',
        department: 'Pharmacy',
        title: 'Accountant',
        organizationRoleId: organizationId + '_system_finance',
      })
    ).rejects.toMatchObject(forbidden);
    await expect(
      organization.updateBrand({
        logoUrl: '',
        markUrl: '',
        faviconUrl: '',
        primaryColor: '#000000',
        accentColor: '#ffffff',
        supportEmail: '',
        fromName: null,
      })
    ).rejects.toMatchObject(forbidden);
    await expect(
      pharmacyInventoryRouter.createCaller(ctx).createCount({
        branchId,
        varianceThreshold: 0,
        readings: [
          {
            inventoryLotId: id('lot'),
            stockLocationId: id('location'),
            countedSealedPacks: 1,
            countedLooseUnits: 0,
          },
        ],
      })
    ).rejects.toMatchObject(forbidden);
    await expect(pharmacyMedicineRouter.createCaller(ctx).catalogueEdits()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message:
        'Your role cannot open the catalog queue. Ask a catalog editor to submit the change or a catalog reviewer to decide it.',
    });
    await expect(
      pharmacySalesRouter.createCaller(ctx).openDrawer({
        branchId,
        deviceId: id('device'),
        businessDate: new Date(),
        openingFloatMinor: 0,
      })
    ).rejects.toMatchObject(forbidden);
  });
  it.each(excludedEmployees)('refuses $orgRole at their assigned branch', async (candidate) => {
    const { pharmacyFinanceRouter } = await import('@/server/routers/pharmacy-finance');
    const finance = pharmacyFinanceRouter.createCaller(contextFor(candidate));
    const forbidden = { code: 'FORBIDDEN', message: 'Finance permission is required.' };
    await expect(finance.workspace({ branchId: pairBranchId })).rejects.toMatchObject(forbidden);
    await expect(
      finance.post({
        branchId: pairBranchId,
        kind: 'EXPENSE',
        reference: 'Supplies',
        amountMinor: 200,
        occurredAt: new Date(),
        idempotencyKey: id('denied-entry'),
      })
    ).rejects.toMatchObject(forbidden);
    await expect(
      finance.financialStatements({
        branchId: pairBranchId,
        from: day(-2) + 'T00:00:00Z',
        to: day(1) + 'T00:00:00Z',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Financial report permission is required.',
    });
    const api = callerFor(candidate);
    await expect(api.list({ branchId: pairBranchId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Finance permission is required.',
    });
    await expect(
      api.pay({
        branchId: pairBranchId,
        invoiceId: id('bill'),
        commandKey: id('denied'),
        reference: 'Payment',
        amountMinor: 1000,
        paidAt: new Date().toISOString(),
        fundingAccount: 'BANK',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Finance permission is required.' });
  });
});
