/**
 * M1-L2 — server enforcement of the restaurant vertical (§2.2 / §2.3 / §6 / §9),
 * at the command boundary. Mock-style, modeled on
 * commands.organization-create.test.ts and commands.package-inheritance.test.ts:
 * every guard is asserted against a fully mocked Prisma client, so the tests
 * prove the server rejects crafted requests without needing a database.
 *
 * All vertical decisions delegate to the L1 catalog (src/lib/vertical-catalog.ts);
 * these tests import from it only to build faithful fixtures, never to restate
 * the compatibility rules the command layer is being tested for.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ZodError } from 'zod';

import {
  AGENCY_DEPARTMENTS,
  PHARMACY_ROLE_TEMPLATES,
  RESTAURANT_DEPARTMENTS,
  RESTAURANT_MODULES,
  RESTAURANT_ROLE_TEMPLATES,
  roleTemplatesForVertical,
} from '@/lib/vertical-catalog';
import { evaluatePharmacyReadiness, PHARMACY_ONBOARDING_STEPS } from '@/lib/pharmacy/onboarding';
import { withOrganizationDefaults } from '@/lib/tenancy/scoped-db';

const mocks = vi.hoisted(() => ({
  pkgFindUnique: vi.fn(),
  pkgCreate: vi.fn(),
  pkgUpdate: vi.fn(),
  orgCreate: vi.fn(),
  orgFindUnique: vi.fn(),
  orgUpdate: vi.fn(),
  roleCreate: vi.fn(),
  userFindFirst: vi.fn(),
  userCreate: vi.fn(),
  branchCreate: vi.fn(),
  // Defaulted because WHA-1181 provisioning enumerates a restaurant's branches
  // to seed their kitchen stations; the activation fixtures below still set
  // their own preflight answer explicitly.
  branchFindMany: vi.fn(async (): Promise<Record<string, unknown>[]> => [{ id: 'branch_1' }]),
  branchCount: vi.fn(),
  // WHA-1206 — the pharmacy branch aggregate, a different table from the
  // restaurant branch above, so a test can tell which one provisioning wrote.
  pharmacyBranchCreate: vi.fn(),
  pharmacyAssignmentCreate: vi.fn(),
  pharmacyShopUpsert: vi.fn(),
  acknowledgementFindMany: vi.fn(),
  // WHA-1181 — restaurant onboarding and activation now also link each
  // organization administrator to a staff profile. Default implementations
  // (which survive `vi.clearAllMocks`) keep the fixtures below about the
  // vertical/package behaviour they were written for.
  staffFindFirst: vi.fn(async () => null),
  staffCreate: vi.fn(async () => ({ id: 'staff_1', primaryBranchId: 'branch_1' })),
  staffFindUnique: vi.fn(async () => ({ id: 'staff_1' })),
  branchFindFirst: vi.fn(async () => ({ id: 'branch_1' })),
  branchFindUnique: vi.fn(async () => ({ id: 'branch_1' })),
  jobRoleFindMany: vi.fn(async () => []),
  jobRoleFindFirst: vi.fn(async () => ({ id: 'jobrole_owner', active: true })),
  jobRoleFindUnique: vi.fn(async () => ({ id: 'jobrole_owner', key: 'owner', active: true })),
  jobRoleCreate: vi.fn(async ({ data }: { data: { key: string } }) => ({
    id: `jobrole_${data.key}`,
    key: data.key,
    capabilities: [],
  })),
  staffJobRoleFindUnique: vi.fn(async () => null),
  staffJobRoleCreate: vi.fn(async () => ({ id: 'holding_1' })),
  stationFindFirst: vi.fn(async () => null),
  stationCreate: vi.fn(async ({ data }: { data: { name: string; branchId: string } }) => ({
    id: 'station_1',
    name: data.name,
    branchId: data.branchId,
  })),
  userFindMany: vi.fn(async () => [
    { id: 'user_admin', name: 'Restaurant Admin', email: 'admin@burger.co' },
  ]),
  assignmentCreate: vi.fn(),
  moduleUpsert: vi.fn(),
  orgModuleFindMany: vi.fn(),
  orgModuleCount: vi.fn(),
  platformModuleFindUnique: vi.fn(),
  platformModuleFindMany: vi.fn(),
  packageModuleUpsert: vi.fn(),
  departmentCreateMany: vi.fn(),
  departmentFindFirst: vi.fn(),
  userFindUnique: vi.fn(),
  userUpdate: vi.fn(),
  auditCreate: vi.fn(),
  tenantAuditCreate: vi.fn(),
  regulatoryProfileFindFirst: vi.fn(),
  organizationExists: vi.fn(),
  seatLock: vi.fn(),
  seatContracts: vi.fn(),
  seatCount: vi.fn(),
  gateStateFindMany: vi.fn(),
  roleCount: vi.fn(),
  publicationEntryCount: vi.fn(),
  barcodedPackCount: vi.fn(),
  inventoryLotCount: vi.fn(),
  supplierCount: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('bcryptjs', () => ({ hash: vi.fn(async () => 'hashed'), compare: vi.fn() }));
vi.mock('@/lib/secret-crypto', () => ({ encryptSecret: vi.fn(), decryptSecret: vi.fn() }));
vi.mock('@/lib/platform/auth', () => ({ assertPlatformCapability: vi.fn() }));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withPlatformDb: vi.fn(async (run: (db: unknown) => Promise<unknown>) => run(platformDb)),
  withTenantDb: vi.fn(async (_organizationId: string, run: (db: unknown) => Promise<unknown>) =>
    run(platformDb)
  ),
  withOrganizationDefaults: vi.fn(
    // Only the tenant-scoped callback can access a pharmacy's shop.
    async (tx: object, _organizationId: string, run: (db: unknown) => Promise<unknown>) =>
      run({ ...tx, pharmacyShop: { upsert: mocks.pharmacyShopUpsert } })
  ),
}));

function record() {
  return vi.fn(async (args: { data?: unknown }) => ({ id: 'row_1', ...(args?.data as object) }));
}

const platformDb = {
  $queryRawUnsafe: mocks.organizationExists,
  $queryRaw: mocks.seatLock,
  platformContract: { aggregate: mocks.seatContracts },
  platformPackage: {
    findUnique: mocks.pkgFindUnique,
    create: mocks.pkgCreate,
    update: mocks.pkgUpdate,
  },
  organization: {
    create: mocks.orgCreate,
    findUnique: mocks.orgFindUnique,
    update: mocks.orgUpdate,
  },
  organizationRole: { create: mocks.roleCreate, count: mocks.roleCount },
  pharmacyOnboardingGateState: { findMany: mocks.gateStateFindMany },
  medicinePublicationEntry: { count: mocks.publicationEntryCount },
  packLevel: { count: mocks.barcodedPackCount },
  pharmacyInventoryLot: { count: mocks.inventoryLotCount },
  pharmacySupplier: { count: mocks.supplierCount },
  organizationDepartment: {
    createMany: mocks.departmentCreateMany,
    findFirst: mocks.departmentFindFirst,
  },
  user: {
    findUnique: mocks.userFindUnique,
    count: mocks.seatCount,
    update: mocks.userUpdate,
    findFirst: mocks.userFindFirst,
    create: mocks.userCreate,
    findMany: mocks.userFindMany,
  },
  organizationBrand: { create: record() },
  organizationEmailSettings: { create: record() },
  organizationDeployment: { create: record() },
  platformJob: { create: record() },
  organizationLifecycleEvent: { create: record() },
  platformAuditLog: { create: mocks.auditCreate },
  auditLog: { create: mocks.tenantAuditCreate },
  notification: { createMany: vi.fn() },
  branchRegulatoryProfile: { findFirst: mocks.regulatoryProfileFindFirst },
  restaurantBranch: {
    create: mocks.branchCreate,
    findMany: mocks.branchFindMany,
    findFirst: mocks.branchFindFirst,
    findUnique: mocks.branchFindUnique,
    count: mocks.branchCount,
  },
  pharmacyBranch: { create: mocks.pharmacyBranchCreate },
  pharmacyBranchAssignment: { create: mocks.pharmacyAssignmentCreate },
  restaurantBranchAssignment: { create: mocks.assignmentCreate },
  restaurantStaffProfile: {
    findFirst: mocks.staffFindFirst,
    create: mocks.staffCreate,
    findUnique: mocks.staffFindUnique,
  },
  // WHA-1181 (5)/(9a): restaurant provisioning also seeds the floor role
  // profiles, grants the administrator the owner role, and gives each branch a
  // default kitchen station. Defaults survive `vi.clearAllMocks` so the fixtures
  // below stay about the vertical/package behaviour they were written for.
  restaurantJobRole: {
    findMany: mocks.jobRoleFindMany,
    findFirst: mocks.jobRoleFindFirst,
    findUnique: mocks.jobRoleFindUnique,
    create: mocks.jobRoleCreate,
  },
  restaurantStaffJobRole: {
    findUnique: mocks.staffJobRoleFindUnique,
    create: mocks.staffJobRoleCreate,
  },
  restaurantStaffJobRoleAudit: { create: record() },
  restaurantKitchenStation: {
    findFirst: mocks.stationFindFirst,
    create: mocks.stationCreate,
  },
  restaurantActivationAcknowledgement: { findMany: mocks.acknowledgementFindMany },
  organizationModule: {
    upsert: mocks.moduleUpsert,
    findMany: mocks.orgModuleFindMany,
    count: mocks.orgModuleCount,
  },
  platformModule: {
    findUnique: mocks.platformModuleFindUnique,
    findMany: mocks.platformModuleFindMany,
  },
  platformPackageModule: { upsert: mocks.packageModuleUpsert },
};

import { executePlatformCommand } from './commands';
import { PlatformSecurityError } from './security';
import { storedPharmacyOperationDenial } from '@/lib/pharmacy/regulatory';
import { assertPlatformCapability } from '@/lib/platform/auth';
import {
  pharmacyApprovalCommand,
  pharmacyApprovalWithdrawCommand,
  PHARMACY_APPROVAL_REASON,
} from './pharmacy-approval';

const actor = { id: 'op_1', role: 'SUPER_ADMIN' } as never;
const request = new Request('https://admin.devfathom.com/api/platform/control', { method: 'POST' });

function createPayload(overrides: Record<string, unknown> = {}) {
  return {
    slug: 'acme',
    legalName: 'Acme Inc',
    displayName: 'Acme',
    deploymentMode: 'SHARED',
    packageId: 'pkg_1',
    timezone: 'Europe/Berlin',
    locale: 'en-US',
    currency: 'usd',
    seatLimit: 25,
    primaryContactName: 'Ops',
    primaryContactEmail: 'ops@acme.com',
    adminName: 'Acme Admin',
    adminEmail: 'admin@acme.com',
    adminPassword: 'a-strong-password',
    ...overrides,
  };
}

function restaurantCreatePayload(overrides: Record<string, unknown> = {}) {
  return createPayload({
    vertical: 'RESTAURANT',
    firstBranchName: 'Main Branch',
    firstBranchAddress: '1 Restaurant Way',
    businessDayCutoff: '04:00',
    ...overrides,
  });
}

function pharmacyCreatePayload(overrides: Record<string, unknown> = {}) {
  return createPayload({
    vertical: 'PHARMACY',
    packageId: 'pkg_p',
    timezone: 'Asia/Karachi',
    firstBranchName: 'Clifton Chemist',
    firstBranchAddress: '21 Khayaban-e-Shamsheer',
    firstBranchCity: 'Karachi',
    firstBranchProvinceCode: 'PK-SD',
    ...overrides,
  });
}

function run(action: string, payload: unknown) {
  return executePlatformCommand(actor, action, payload, request);
}

function caught(promise: Promise<unknown>) {
  return promise.catch((error: unknown) => error);
}

const HOSTILE_AUDIT_INPUT = 'token_live_VERTICAL_SECRET';

function expectSanitizedModuleFailureAudit() {
  expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
  expect(mocks.auditCreate).toHaveBeenCalledWith({
    data: expect.objectContaining({
      action: 'organization.module',
      success: false,
      reason: 'Platform command validation failed.',
      error: 'Platform command validation failed.',
      metadata: { outcomeCategory: 'validation_failed' },
    }),
  });
  expect(JSON.stringify(mocks.auditCreate.mock.calls[0])).not.toContain(HOSTILE_AUDIT_INPUT);
}

// ---------------------------------------------------------------------------
// §2.3 — organization.create: vertical stamping + package compatibility
// ---------------------------------------------------------------------------
describe('organization.create vertical + package compatibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.userFindFirst.mockResolvedValue(null);
    mocks.userCreate.mockResolvedValue({ id: 'user_admin' });
    mocks.orgCreate.mockResolvedValue({ id: 'org_new', slug: 'acme' });
    mocks.roleCreate.mockResolvedValue({ id: 'role_x' });
    mocks.branchCreate.mockResolvedValue({ id: 'branch_1' });
    mocks.assignmentCreate.mockResolvedValue({ id: 'assign_1' });
    mocks.pharmacyBranchCreate.mockResolvedValue({ id: 'pharmacy_branch_main' });
    mocks.pharmacyAssignmentCreate.mockResolvedValue({ id: 'pharmacy_assign_1' });
    mocks.departmentCreateMany.mockResolvedValue({ count: 0 });
  });

  it('provisions the university administrator, staff offices and Pakistan launch defaults', async () => {
    mocks.pkgFindUnique.mockResolvedValue({
      id: 'pkg_1',
      active: true,
      defaultSeats: 250,
      vertical: 'UNIVERSITY',
      moduleLinks: [{ enabled: true, module: { key: 'university-core', active: true } }],
    });
    await run(
      'organization.create',
      createPayload({
        vertical: 'UNIVERSITY',
        timezone: undefined,
        currency: undefined,
      })
    );
    expect(mocks.orgCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          vertical: 'UNIVERSITY',
          timezone: 'Asia/Karachi',
          currency: 'PKR',
        }),
      })
    );
    const keys = mocks.roleCreate.mock.calls.map(([call]) => call.data.key);
    expect(keys).toContain('university-admin');
    expect(keys).toContain('university-registrar');
    expect(keys).toContain('university-admissions-officer');
    expect(new Set(keys).size).toBe(keys.length);
    expect(mocks.userCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          role: 'ADMIN',
          department: 'REGISTRY',
          organizationRoleId: 'role_x',
        }),
      })
    );
    expect(mocks.branchCreate).not.toHaveBeenCalled();
  });

  it('stamps an AGENCY organization by default and writes no restaurant rows', async () => {
    mocks.pkgFindUnique.mockResolvedValue({
      id: 'pkg_1',
      active: true,
      defaultSeats: 25,
      vertical: 'AGENCY',
      moduleLinks: [],
    });

    await run('organization.create', createPayload());

    expect(mocks.orgCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ vertical: 'AGENCY' }) })
    );
    // AGENCY path is byte-identical: exactly the bootstrap admin role, no branch.
    expect(mocks.roleCreate).toHaveBeenCalledTimes(1);
    expect(mocks.pharmacyShopUpsert).not.toHaveBeenCalled();
    expect(mocks.branchCreate).not.toHaveBeenCalled();
    expect(mocks.assignmentCreate).not.toHaveBeenCalled();
  });

  it('provisions a RESTAURANT organization: default branch, admin assignment, role templates', async () => {
    mocks.pkgFindUnique.mockResolvedValue({
      id: 'pkg_r',
      active: true,
      defaultSeats: 25,
      vertical: 'RESTAURANT',
      moduleLinks: [{ moduleId: 'restaurant-core', enabled: true }],
    });

    await run('organization.create', restaurantCreatePayload({ packageId: 'pkg_r' }));

    expect(mocks.orgCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ vertical: 'RESTAURANT' }) })
    );
    expect(mocks.pharmacyShopUpsert).not.toHaveBeenCalled();
    // One default branch on the org timezone, conservative name.
    expect(mocks.branchCreate).toHaveBeenCalledTimes(1);
    expect(mocks.branchCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org_new',
          timezone: 'Europe/Berlin',
          isDefault: true,
        }),
      })
    );
    // Admin assigned to the default branch.
    expect(mocks.assignmentCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ branchId: 'branch_1', userId: 'user_admin' }),
      })
    );
    // Bootstrap admin role + every restaurant role template from the catalog.
    expect(mocks.roleCreate).toHaveBeenCalledTimes(1 + RESTAURANT_ROLE_TEMPLATES.length);
    const createdRoleKeys = mocks.roleCreate.mock.calls.map(
      (call) => (call[0] as { data: { key: string } }).data.key
    );
    for (const template of RESTAURANT_ROLE_TEMPLATES) {
      expect(createdRoleKeys).toContain(template.key);
    }
  });

  // WHA-278 — `User.department` is a composite FK onto organization_departments.
  // A newly created organization therefore cannot hold its own administrator
  // unless provisioning seeds the vertical's departments first.
  it('seeds AGENCY departments from the catalog before creating the administrator', async () => {
    mocks.pkgFindUnique.mockResolvedValue({
      id: 'pkg_1',
      active: true,
      defaultSeats: 25,
      vertical: 'AGENCY',
      moduleLinks: [],
    });

    await run('organization.create', createPayload());

    expect(mocks.departmentCreateMany).toHaveBeenCalledTimes(1);
    const seeded = (
      mocks.departmentCreateMany.mock.calls[0]![0] as {
        data: { organizationId: string; key: string; name: string; sortOrder: number }[];
      }
    ).data;
    expect(seeded.map((row) => row.key)).toEqual(AGENCY_DEPARTMENTS.map((d) => d.key));
    expect(seeded.every((row) => row.organizationId === 'org_new')).toBe(true);
    // No restaurant leakage into an agency tenant.
    for (const restaurantDepartment of RESTAURANT_DEPARTMENTS) {
      expect(seeded.map((row) => row.key)).not.toContain(restaurantDepartment.key);
    }
    // The administrator is filed under a department that was actually seeded.
    const adminDepartment = (mocks.userCreate.mock.calls[0]![0] as { data: { department: string } })
      .data.department;
    expect(adminDepartment).toBe('LEADERSHIP');
    expect(seeded.map((row) => row.key)).toContain(adminDepartment);
    // Ordering is the FK constraint: departments must exist before the user.
    expect(mocks.departmentCreateMany.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.userCreate.mock.invocationCallOrder[0]!
    );
  });

  it('seeds RESTAURANT departments only, and files the admin front of house', async () => {
    mocks.pkgFindUnique.mockResolvedValue({
      id: 'pkg_r',
      active: true,
      defaultSeats: 25,
      vertical: 'RESTAURANT',
      moduleLinks: [{ moduleId: 'restaurant-core', enabled: true }],
    });

    await run('organization.create', restaurantCreatePayload({ packageId: 'pkg_r' }));

    const seeded = (
      mocks.departmentCreateMany.mock.calls[0]![0] as {
        data: { key: string; name: string }[];
      }
    ).data;
    expect(seeded.map((row) => row.key)).toEqual(RESTAURANT_DEPARTMENTS.map((d) => d.key));
    expect(seeded.map((row) => row.name)).toContain('Kitchen');
    expect(seeded.map((row) => row.name)).toContain('Front of House');
    // The agency enum must not leak into a restaurant tenant.
    for (const agencyDepartment of AGENCY_DEPARTMENTS) {
      expect(seeded.map((row) => row.key)).not.toContain(agencyDepartment.key);
    }
    // 'LEADERSHIP' does not exist for this vertical, so the admin cannot use it.
    const adminDepartment = (mocks.userCreate.mock.calls[0]![0] as { data: { department: string } })
      .data.department;
    expect(adminDepartment).toBe('FRONT_OF_HOUSE');
    expect(seeded.map((row) => row.key)).toContain(adminDepartment);
  });

  describe('pharmacy shop provisioning', () => {
    beforeEach(() => {
      mocks.pkgFindUnique.mockResolvedValue({
        id: 'pkg_p',
        active: true,
        defaultSeats: 25,
        vertical: 'PHARMACY',
        moduleLinks: [],
      });
    });

    it('provisions one disabled shop within the same transaction and leaves an existing shop unchanged', async () => {
      await run('organization.create', pharmacyCreatePayload());

      expect(withOrganizationDefaults).toHaveBeenCalledExactlyOnceWith(
        platformDb,
        'org_new',
        expect.any(Function)
      );
      expect(mocks.pharmacyShopUpsert).toHaveBeenCalledExactlyOnceWith({
        where: { organizationId: 'org_new' },
        create: { organizationId: 'org_new', enabled: false },
        update: {},
        select: { organizationId: true },
      });
    });

    it('aborts pharmacy provisioning if the shop cannot be created', async () => {
      const failure = new Error('Synthetic shop insert failure');
      mocks.pharmacyShopUpsert.mockRejectedValueOnce(failure);

      await expect(run('organization.create', pharmacyCreatePayload())).rejects.toBe(failure);
      expect(mocks.auditCreate).toHaveBeenCalledExactlyOnceWith({
        data: expect.objectContaining({ action: 'organization.create', success: false }),
      });
    });
  });

  // -------------------------------------------------------------------------
  // WHA-1206 — a PHARMACY organization is provisioned the same way: its own
  // first branch and its own role templates. Before this, both were seeded only
  // inside the RESTAURANT block, so a pharmacy was created holding one `admin`
  // role and no branch — a tenant whose OWNER_AND_ROLE_TEMPLATES and
  // PREMISES_AND_LICENCES gates could never pass without a manual database write.
  // -------------------------------------------------------------------------
  it('provisions a PHARMACY organization: its own branch aggregate and role templates', async () => {
    mocks.roleCreate.mockImplementation(async ({ data }: { data: { key: string } }) => ({
      id: `role_${data.key}`,
    }));
    mocks.pkgFindUnique.mockResolvedValue({
      id: 'pkg_p',
      active: true,
      defaultSeats: 25,
      vertical: 'PHARMACY',
      moduleLinks: [{ moduleId: 'pharmacy-core', enabled: true }],
    });

    await run('organization.create', pharmacyCreatePayload());

    expect(mocks.orgCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ vertical: 'PHARMACY' }) })
    );
    // The pharmacy branch aggregate, not the restaurant one: the regulatory
    // profile PLAT-02 writes has a composite FK onto `pharmacy_branches`.
    expect(mocks.pharmacyBranchCreate).toHaveBeenCalledTimes(1);
    expect(mocks.pharmacyBranchCreate).toHaveBeenCalledWith({
      data: {
        organizationId: 'org_new',
        code: 'MAIN',
        name: 'Clifton Chemist',
        addressLine: '21 Khayaban-e-Shamsheer',
        city: 'Karachi',
        provinceCode: 'PK-SD',
      },
    });
    // #479 — the bootstrap administrator is assigned to MAIN so branch-scoped
    // pharmacy work (PV filing/review) is not refused for a solo pharmacy.
    expect(mocks.pharmacyAssignmentCreate).toHaveBeenCalledTimes(1);
    expect(mocks.pharmacyAssignmentCreate).toHaveBeenCalledWith({
      data: { organizationId: 'org_new', branchId: 'pharmacy_branch_main', userId: 'user_admin' },
    });
    expect(mocks.branchCreate).not.toHaveBeenCalled();
    expect(mocks.assignmentCreate).not.toHaveBeenCalled();
    // Bootstrap admin role + every pharmacy template, including the optional one.
    const createdRoleKeys = mocks.roleCreate.mock.calls.map(
      (call) => (call[0] as { data: { key: string } }).data.key
    );
    expect(mocks.roleCreate).toHaveBeenCalledTimes(1 + PHARMACY_ROLE_TEMPLATES.length);
    for (const template of roleTemplatesForVertical('PHARMACY')) {
      expect(createdRoleKeys).toContain(template.key);
    }
    // Provisioning makes the opt-in role available; it never assigns it by default.
    expect(mocks.userCreate).toHaveBeenCalledTimes(1);
    expect(mocks.userCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        role: 'ADMIN',
        organizationRoleId: 'role_admin',
      }),
    });
    expect(mocks.roleCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        key: 'owner-operator',
        permissions: {
          create: [
            'finance:read',
            'finance:manage',
            'reports:operational',
            'reports:financial',
            'pharmacy:orders',
            'pharmacy:dispense',
            'pharmacy:catalogue-review',
            'pharmacy:safety',
            'pharmacy:procurement',
            'pharmacy:inventory',
            'pharmacy:counter',
            'pharmacy:close',
            'pharmacy:shift-close',
            'pharmacy:manage',
            'pharmacy:procurement-approve',
            'pharmacy:catalogue-edit',
            'sop:manage',
            'sop:complete',
            'sop:verify',
          ].map((capability) => ({ organizationId: 'org_new', capability, effect: 'ALLOW' })),
        },
      }),
    });
    // #479: the bootstrap admin keeps `*` and gains only the exact pharmacy:safety
    // grant the wildcard cannot reach, so a solo pharmacy can file and review PV.
    expect(mocks.roleCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        key: 'admin',
        permissions: {
          create: ['*', 'pharmacy:safety'].map((capability) => ({
            organizationId: 'org_new',
            capability,
            effect: 'ALLOW',
          })),
        },
      }),
    });
    expect(mocks.roleCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        key: 'owner',
        permissions: {
          // DEV-751 appends the generic SOP actions after the base Owner grants.
          create: [
            'pharmacy:*',
            'reports:operational',
            'reports:financial',
            'pharmacy:safety',
            'sop:manage',
            'sop:complete',
            'sop:verify',
          ].map((capability) => ({ organizationId: 'org_new', capability, effect: 'ALLOW' })),
        },
      }),
    });
    // No restaurant template leaked into a pharmacy tenant.
    for (const template of RESTAURANT_ROLE_TEMPLATES) {
      if (roleTemplatesForVertical('PHARMACY').some((one) => one.key === template.key)) continue;
      expect(createdRoleKeys).not.toContain(template.key);
    }
  });

  it('refuses a PHARMACY create that names no premises for its first branch', async () => {
    mocks.pkgFindUnique.mockResolvedValue({
      id: 'pkg_p',
      active: true,
      defaultSeats: 25,
      vertical: 'PHARMACY',
      moduleLinks: [],
    });

    const error = await caught(
      run(
        'organization.create',
        createPayload({ vertical: 'PHARMACY', packageId: 'pkg_p', timezone: 'Asia/Karachi' })
      )
    );

    // Every missing premises column is reported on its own field, so the
    // operator form marks all four at once rather than one per submission.
    const paths = ((error as ZodError).issues ?? []).map((issue) => issue.path.join('.'));
    expect(paths).toEqual(
      expect.arrayContaining([
        'firstBranchName',
        'firstBranchAddress',
        'firstBranchCity',
        'firstBranchProvinceCode',
      ])
    );
    expect(mocks.orgCreate).not.toHaveBeenCalled();
    expect(mocks.pharmacyBranchCreate).not.toHaveBeenCalled();
  });

  it('refuses a province no pharmacy surface can name', async () => {
    mocks.pkgFindUnique.mockResolvedValue({
      id: 'pkg_p',
      active: true,
      defaultSeats: 25,
      vertical: 'PHARMACY',
      moduleLinks: [],
    });

    const error = await caught(
      run('organization.create', pharmacyCreatePayload({ firstBranchProvinceCode: 'PK-ZZ' }))
    );

    expect(((error as ZodError).issues ?? []).map((issue) => issue.path.join('.'))).toContain(
      'firstBranchProvinceCode'
    );
    expect(mocks.pharmacyBranchCreate).not.toHaveBeenCalled();
  });

  it('leaves the AGENCY path untouched: no branch of either kind, no template roles', async () => {
    // The guard this fix widened. `AGENCY_ROLE_TEMPLATES` repeats the bootstrap
    // `admin` role and adds `member`; seeding it would collide on the
    // (organizationId, key) unique index and change every agency onboarding.
    mocks.pkgFindUnique.mockResolvedValue({
      id: 'pkg_1',
      active: true,
      defaultSeats: 25,
      vertical: 'AGENCY',
      moduleLinks: [],
    });

    await run('organization.create', createPayload());

    expect(mocks.roleCreate).toHaveBeenCalledTimes(1);
    expect((mocks.roleCreate.mock.calls[0]![0] as { data: { key: string } }).data.key).toBe(
      'admin'
    );
    expect(mocks.branchCreate).not.toHaveBeenCalled();
    expect(mocks.pharmacyBranchCreate).not.toHaveBeenCalled();
  });

  it('rejects a crafted RESTAURANT create carrying an AGENCY package', async () => {
    mocks.pkgFindUnique.mockResolvedValue({
      id: 'pkg_a',
      active: true,
      defaultSeats: 25,
      vertical: 'AGENCY',
      moduleLinks: [],
    });

    const error = await caught(
      run('organization.create', restaurantCreatePayload({ packageId: 'pkg_a' }))
    );

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect(error).toMatchObject({ status: 400 });
    expect((error as PlatformSecurityError).message).toContain('RESTAURANT');
    expect(mocks.orgCreate).not.toHaveBeenCalled();
    expect(mocks.branchCreate).not.toHaveBeenCalled();
  });

  it('rejects a crafted AGENCY create carrying a RESTAURANT package', async () => {
    mocks.pkgFindUnique.mockResolvedValue({
      id: 'pkg_r',
      active: true,
      defaultSeats: 25,
      vertical: 'RESTAURANT',
      moduleLinks: [],
    });

    const error = await caught(
      run('organization.create', createPayload({ vertical: 'AGENCY', packageId: 'pkg_r' }))
    );

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect(error).toMatchObject({ status: 400 });
    expect(mocks.orgCreate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// §2.2 / §2.3 — organization.update: immutability + package compatibility
// ---------------------------------------------------------------------------
describe('organization.update vertical immutability + package compatibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.orgUpdate.mockResolvedValue({ id: 'org_1' });
    mocks.branchCount.mockResolvedValue(0);
    mocks.orgModuleCount.mockResolvedValue(0);
  });

  it('allows a pre-activation vertical correction with a compatible package', async () => {
    mocks.orgFindUnique.mockResolvedValue({
      id: 'org_1',
      vertical: 'AGENCY',
      activatedAt: null,
      packageId: 'pkg_a',
      status: 'ONBOARDING',
      deploymentMode: 'SHARED',
    });
    mocks.pkgFindUnique.mockResolvedValue({ active: true, vertical: 'RESTAURANT' });

    await run('organization.update', {
      id: 'org_1',
      vertical: 'RESTAURANT',
      reason: 'Correct onboarding classification',
      packageId: 'pkg_r',
    });

    expect(mocks.orgUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ vertical: 'RESTAURANT' }) })
    );
  });

  it('rejects a vertical change once the organization is activated', async () => {
    mocks.orgFindUnique.mockResolvedValue({
      id: 'org_1',
      vertical: 'AGENCY',
      activatedAt: new Date('2026-01-01T00:00:00.000Z'),
      packageId: 'pkg_a',
      status: 'ACTIVE',
      deploymentMode: 'SHARED',
    });

    const error = await caught(
      run('organization.update', {
        id: 'org_1',
        vertical: 'RESTAURANT',
        reason: 'Correct onboarding classification',
      })
    );

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect(error).toMatchObject({ status: 400 });
    expect((error as PlatformSecurityError).message).toContain('early onboarding');
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it('allows re-passing the same vertical after activation (no-op)', async () => {
    mocks.orgFindUnique.mockResolvedValue({
      id: 'org_1',
      vertical: 'RESTAURANT',
      activatedAt: new Date('2026-01-01T00:00:00.000Z'),
      packageId: null,
      status: 'ACTIVE',
      deploymentMode: 'SHARED',
    });

    await run('organization.update', {
      id: 'org_1',
      vertical: 'RESTAURANT',
      displayName: 'Acme 2',
    });

    expect(mocks.orgUpdate).toHaveBeenCalledTimes(1);
  });

  it('rejects a crafted package change to an incompatible package', async () => {
    mocks.orgFindUnique.mockResolvedValue({
      id: 'org_1',
      vertical: 'RESTAURANT',
      activatedAt: new Date('2026-01-01T00:00:00.000Z'),
      packageId: 'pkg_r',
      status: 'ACTIVE',
      deploymentMode: 'SHARED',
    });
    mocks.pkgFindUnique.mockResolvedValue({ active: true, vertical: 'AGENCY' });

    const error = await caught(run('organization.update', { id: 'org_1', packageId: 'pkg_a' }));

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect(error).toMatchObject({ status: 400 });
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it('rejects a pre-activation vertical change that strands the existing package', async () => {
    mocks.orgFindUnique.mockResolvedValue({
      id: 'org_1',
      vertical: 'AGENCY',
      activatedAt: null,
      packageId: 'pkg_a',
      status: 'ONBOARDING',
      deploymentMode: 'SHARED',
    });
    const error = await caught(
      run('organization.update', {
        id: 'org_1',
        vertical: 'RESTAURANT',
        reason: 'Correct onboarding classification',
      })
    );

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect(error).toMatchObject({ status: 400 });
    expect((error as PlatformSecurityError).message).toContain('together');
    expect(mocks.pkgFindUnique).not.toHaveBeenCalled();
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it('rejects correction after vertical-owned rows exist', async () => {
    mocks.orgFindUnique.mockResolvedValue({
      id: 'org_1',
      vertical: 'AGENCY',
      activatedAt: null,
      packageId: 'pkg_a',
      status: 'ONBOARDING',
      deploymentMode: 'SHARED',
    });
    mocks.branchCount.mockResolvedValue(1);

    const error = await caught(
      run('organization.update', {
        id: 'org_1',
        vertical: 'RESTAURANT',
        reason: 'Correct onboarding classification',
        packageId: 'pkg_r',
      })
    );

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect(error).toMatchObject({ status: 400 });
    expect((error as PlatformSecurityError).message).toContain('setup has started');
    expect(mocks.pkgFindUnique).not.toHaveBeenCalled();
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// §6 — organization.module: enablement guard
// ---------------------------------------------------------------------------
describe('organization.module enablement guard', () => {
  const modulePayload = (moduleId: string) => ({
    organizationId: 'org_1',
    moduleId,
    status: 'ENABLED',
    reason: HOSTILE_AUDIT_INPUT,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.moduleUpsert.mockResolvedValue({ id: 'orgmod_1' });
    mocks.organizationExists.mockResolvedValue([]);
    mocks.auditCreate.mockImplementation(async ({ data }) => ({ id: 'audit_1', ...data }));
  });

  it('allows a restaurant module on a restaurant organization', async () => {
    mocks.orgFindUnique.mockResolvedValue({ vertical: 'RESTAURANT' });
    mocks.platformModuleFindUnique.mockResolvedValue({ key: 'restaurant-pos' });

    await run('organization.module', modulePayload('mod_pos'));

    expect(mocks.moduleUpsert).toHaveBeenCalledTimes(1);
  });

  it('rejects a restaurant module on an agency organization', async () => {
    mocks.orgFindUnique.mockResolvedValue({ vertical: 'AGENCY' });
    mocks.platformModuleFindUnique.mockResolvedValue({ key: 'restaurant-pos' });

    const error = await caught(run('organization.module', modulePayload('mod_pos')));

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect(error).toMatchObject({ status: 400 });
    expect(mocks.moduleUpsert).not.toHaveBeenCalled();
    expectSanitizedModuleFailureAudit();
  });

  it('rejects an agency module on a restaurant organization', async () => {
    mocks.orgFindUnique.mockResolvedValue({ vertical: 'RESTAURANT' });
    mocks.platformModuleFindUnique.mockResolvedValue({ key: 'projects' });

    const error = await caught(run('organization.module', modulePayload('mod_dash')));

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect(error).toMatchObject({ status: 400 });
    expect(mocks.moduleUpsert).not.toHaveBeenCalled();
    expectSanitizedModuleFailureAudit();
  });

  it('allows shared platform modules on either vertical', async () => {
    mocks.orgFindUnique.mockResolvedValue({ vertical: 'RESTAURANT' });
    mocks.platformModuleFindUnique.mockResolvedValue({ key: 'hr' });

    await run('organization.module', modulePayload('mod_hr'));

    expect(mocks.moduleUpsert).toHaveBeenCalledTimes(1);
  });

  it('rejects disabling a baseline module', async () => {
    mocks.orgFindUnique.mockResolvedValue({ vertical: 'AGENCY' });
    mocks.platformModuleFindUnique.mockResolvedValue({ key: 'dashboard' });

    const error = await caught(
      run('organization.module', { ...modulePayload('mod_dashboard'), status: 'DISABLED' })
    );

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect(mocks.moduleUpsert).not.toHaveBeenCalled();
  });

  it('rejects an unknown module id', async () => {
    mocks.orgFindUnique.mockResolvedValue({ vertical: 'RESTAURANT' });
    mocks.platformModuleFindUnique.mockResolvedValue(null);

    const error = await caught(run('organization.module', modulePayload('mod_missing')));

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect(mocks.moduleUpsert).not.toHaveBeenCalled();
  });

  it.each([
    ['DISABLED', 'ONBOARDING'],
    ['EXPIRED', 'ACTIVE'],
  ] as const)(
    'rejects %s for mandatory Restaurant Core while %s',
    async (status, organizationStatus) => {
      mocks.orgFindUnique.mockResolvedValue({
        vertical: 'RESTAURANT',
        status: organizationStatus,
      });
      mocks.platformModuleFindUnique.mockResolvedValue({ key: 'restaurant-core' });

      const error = await caught(
        run('organization.module', { ...modulePayload('mod_core'), status })
      );

      expect(error).toBeInstanceOf(PlatformSecurityError);
      expect(error).toMatchObject({ status: 400 });
      expect((error as PlatformSecurityError).message).toContain('mandatory');
      expect(mocks.moduleUpsert).not.toHaveBeenCalled();
      expectSanitizedModuleFailureAudit();
    }
  );
});

// ---------------------------------------------------------------------------
// §2.3 — catalog.package.upsert: vertical metadata
// ---------------------------------------------------------------------------
describe('catalog.package.upsert vertical metadata', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pkgCreate.mockResolvedValue({ id: 'pkg_new' });
    mocks.pkgUpdate.mockResolvedValue({ id: 'pkg_1' });
  });

  it('stamps the vertical when creating a package', async () => {
    await run('catalog.package.upsert', {
      key: 'restaurant-essentials',
      name: 'Restaurant Essentials',
      vertical: 'RESTAURANT',
      defaultSeats: 10,
    });

    expect(mocks.pkgCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ vertical: 'RESTAURANT' }) })
    );
  });

  it('leaves the vertical untouched on update when omitted', async () => {
    await run('catalog.package.upsert', {
      id: 'pkg_1',
      key: 'restaurant-essentials',
      name: 'Restaurant Essentials',
      defaultSeats: 10,
    });

    const updateArg = mocks.pkgUpdate.mock.calls[0]?.[0] as { data: Record<string, unknown> };
    expect(updateArg.data).not.toHaveProperty('vertical');
    expect(updateArg.data).toHaveProperty('version');
  });
});

describe('catalog.package.module band compatibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pkgFindUnique.mockResolvedValue({ vertical: 'AGENCY' });
    mocks.packageModuleUpsert.mockResolvedValue({ id: 'link_1' });
  });

  const attach = () =>
    run('catalog.package.module', {
      packageId: 'pkg_1',
      moduleId: 'mod_1',
      enabled: true,
    });

  it('allows a shared platform module', async () => {
    mocks.platformModuleFindUnique.mockResolvedValue({
      key: 'chat',
      band: 'PLATFORM',
      vertical: null,
    });

    await attach();

    expect(mocks.packageModuleUpsert).toHaveBeenCalledTimes(1);
  });

  it('rejects baseline plumbing and cross-vertical modules', async () => {
    mocks.platformModuleFindUnique.mockResolvedValue({
      key: 'dashboard',
      band: 'BASELINE',
      vertical: null,
    });
    expect(await caught(attach())).toBeInstanceOf(PlatformSecurityError);

    mocks.platformModuleFindUnique.mockResolvedValue({
      key: 'restaurant-pos',
      band: 'VERTICAL_OPTIONAL',
      vertical: 'RESTAURANT',
    });
    expect(await caught(attach())).toBeInstanceOf(PlatformSecurityError);
    expect(mocks.packageModuleUpsert).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// §9 Step 7 — activation preflight matrix (via organization.transition → ACTIVE)
// ---------------------------------------------------------------------------
describe('restaurant activation preflight', () => {
  const restaurantModuleRows = RESTAURANT_MODULES.map((module) => ({
    id: module.key,
    key: module.key,
  }));

  /** A restaurant org shaped for the transition `before` lookup AND the
   * preflight `include`. `moduleLinks` moduleIds equal the module keys. */
  function activationState(
    overrides: {
      packageVertical?: string;
      moduleLinks?: Array<{ moduleId: string }>;
      users?: unknown[];
      deployments?: unknown[];
    } = {}
  ) {
    return {
      id: 'org_r',
      vertical: 'RESTAURANT',
      status: 'ONBOARDING',
      activatedAt: null,
      packageId: 'pkg_r',
      package: {
        vertical: overrides.packageVertical ?? 'RESTAURANT',
        moduleLinks: overrides.moduleLinks ?? [
          { moduleId: 'restaurant-core' },
          { moduleId: 'restaurant-pos' },
        ],
      },
      modules: [],
      users: overrides.users ?? [{ id: 'admin_1' }],
      deployments: overrides.deployments ?? [{ id: 'dep_1' }],
    };
  }

  const transition = () =>
    run('organization.transition', {
      id: 'org_r',
      status: 'ACTIVE',
      reason: 'Activating after onboarding checks',
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.orgUpdate.mockResolvedValue({ id: 'org_r', status: 'ACTIVE' });
    mocks.platformModuleFindMany.mockResolvedValue(restaurantModuleRows);
    mocks.orgModuleFindMany.mockResolvedValue([]);
    mocks.branchFindMany.mockResolvedValue([
      {
        id: 'branch_1',
        name: 'Main Branch',
        address: '1 Restaurant Way',
        timezone: 'Europe/Berlin',
        businessDayCutoff: '04:00',
      },
    ]);
    mocks.acknowledgementFindMany.mockResolvedValue(
      ['TAX', 'PAYMENT', 'DEVICE', 'OPERATOR'].map((kind) => ({
        kind,
        policyReference: `${kind.toLowerCase()}-policy-v1`,
      }))
    );
  });

  it('activates a fully-provisioned restaurant organization', async () => {
    mocks.orgFindUnique.mockResolvedValue(activationState());

    await expect(transition()).resolves.toBeDefined();
    expect(mocks.orgUpdate).toHaveBeenCalledTimes(1);
  });

  it('fails when Restaurant Core is not enabled', async () => {
    mocks.orgFindUnique.mockResolvedValue(
      activationState({ moduleLinks: [{ moduleId: 'restaurant-pos' }] })
    );

    const error = await caught(transition());
    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect((error as PlatformSecurityError).message).toContain('Restaurant Core');
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it('fails when only Restaurant Core is enabled (no additional operational module)', async () => {
    mocks.orgFindUnique.mockResolvedValue(
      activationState({ moduleLinks: [{ moduleId: 'restaurant-core' }] })
    );

    const error = await caught(transition());
    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect((error as PlatformSecurityError).message).toContain('additional');
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it('honors an override that disables Restaurant Core', async () => {
    mocks.orgFindUnique.mockResolvedValue(activationState());
    mocks.orgModuleFindMany.mockResolvedValue([
      { moduleId: 'restaurant-core', status: 'DISABLED' },
    ]);

    const error = await caught(transition());
    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect((error as PlatformSecurityError).message).toContain('Restaurant Core');
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it('fails without an active default branch', async () => {
    mocks.orgFindUnique.mockResolvedValue(activationState());
    mocks.branchFindMany.mockResolvedValue([]);

    const error = await caught(transition());
    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect((error as PlatformSecurityError).message).toContain('default restaurant branch');
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it('fails when the assigned package is not restaurant-compatible', async () => {
    mocks.orgFindUnique.mockResolvedValue(activationState({ packageVertical: 'AGENCY' }));

    const error = await caught(transition());
    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect((error as PlatformSecurityError).message).toContain('restaurant-compatible');
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// §9 Step 7 — AGENCY preflight is unchanged: it never runs restaurant checks
// ---------------------------------------------------------------------------
describe('agency activation preflight unchanged', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.orgUpdate.mockResolvedValue({ id: 'org_a', status: 'ACTIVE' });
  });

  it('activates an agency org with no branch and no restaurant modules', async () => {
    mocks.orgFindUnique.mockResolvedValue({
      id: 'org_a',
      vertical: 'AGENCY',
      status: 'ONBOARDING',
      activatedAt: null,
      packageId: 'pkg_a',
      package: { vertical: 'AGENCY', moduleLinks: [{ moduleId: 'mod_dashboard' }] },
      modules: [],
      users: [{ id: 'admin_1' }],
      deployments: [{ id: 'dep_1' }],
    });

    await expect(
      run('organization.transition', {
        id: 'org_a',
        status: 'ACTIVE',
        reason: 'Activating after onboarding checks',
      })
    ).resolves.toBeDefined();

    expect(mocks.orgUpdate).toHaveBeenCalledTimes(1);
    // No restaurant-only preflight queries were made for an agency org.
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
    expect(mocks.acknowledgementFindMany).not.toHaveBeenCalled();
    expect(mocks.platformModuleFindMany).not.toHaveBeenCalled();
  });
});

/** A pharmacy organization that already clears the vertical-agnostic preflight. */
function pharmacyOrg() {
  return {
    id: 'org_p',
    vertical: 'PHARMACY',
    status: 'ONBOARDING',
    activatedAt: null,
    packageId: 'pkg_p',
    package: { vertical: 'PHARMACY', moduleLinks: [{ moduleId: 'mod_pharmacy_core' }] },
    modules: [],
    users: [{ id: 'admin_1' }],
    deployments: [{ id: 'dep_1' }],
  };
}

/**
 * An effective PLAT-02 profile on confirmed jurisdiction rules. It carries both
 * the `branchId` the activation lookup selects and the full snapshot
 * `assertStoredBranchMayOperate` evaluates, so one `mockResolvedValue` serves
 * every call the preflight and the readiness evaluation make.
 */
const VALID_PROFILE = {
  branchId: 'branch-p',
  provinceCode: 'PK-SD',
  premises: { addressLine: '1 Test Road', city: 'Karachi' },
  branch: {
    active: true,
    provinceCode: 'PK-SD',
    addressLine: '1 Test Road',
    city: 'Karachi',
  },
  licenceCategory: 'PHARMACY',
  licenceValidFrom: new Date('2026-01-01'),
  licenceValidTo: new Date('2027-01-01'),
  licenceEvidenceFileRef: 'evidence://pharmacy-licence',
  permittedSchedules: ['RX'],
  qualifiedPersonRegistration: 'QP-1',
  qualifiedPersonValidFrom: new Date('2026-01-01'),
  qualifiedPersonValidTo: new Date('2027-01-01'),
  qualifiedPersonCoverageRosterRef: 'roster-1',
  jurisdictionRuleSet: {
    licenceCategories: { provisional: false, values: ['PHARMACY'] },
    permittedSchedules: { provisional: false, values: ['RX'] },
    pharmacistCoverageRule: { provisional: false, values: {} },
  },
};

/** Every one of the twelve gates recorded PASSED, with a full attestation. */
function allGatesClaimedPassed() {
  mocks.gateStateFindMany.mockResolvedValue(
    PHARMACY_ONBOARDING_STEPS.map((step) => ({
      gate: step.gate,
      status: 'PASSED',
      evidenceRef: `evidence://${step.gate}`,
      actorId: 'seed',
      recordedAt: new Date('2026-09-02T00:00:00.000Z'),
    }))
  );
}

/** No gate row recorded, and no backing data behind any evidence-backed gate. */
function noReadinessEvidence() {
  mocks.gateStateFindMany.mockResolvedValue([]);
  mocks.roleCount.mockResolvedValue(0);
  mocks.publicationEntryCount.mockResolvedValue(0);
  mocks.barcodedPackCount.mockResolvedValue(0);
  mocks.inventoryLotCount.mockResolvedValue(0);
  mocks.supplierCount.mockResolvedValue(0);
}

/** Backing data present for all six evidence-backed gates. */
function allReadinessEvidence() {
  // Standard organizations need only the original eight pharmacy roles.
  mocks.roleCount.mockResolvedValue(8);
  mocks.publicationEntryCount.mockResolvedValue(1);
  mocks.barcodedPackCount.mockResolvedValue(1);
  mocks.inventoryLotCount.mockResolvedValue(1);
  mocks.supplierCount.mockResolvedValue(1);
}

describe('pharmacy activation preflight', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fails closed without a valid effective-dated regulatory profile', async () => {
    mocks.orgFindUnique.mockResolvedValue(pharmacyOrg());
    noReadinessEvidence();

    await expect(
      run('organization.transition', {
        id: 'org_p',
        status: 'ACTIVE',
        reason: 'Attempt pharmacy activation',
      })
    ).rejects.toThrow(/PROFILE_MISSING/);
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it('fails closed when the regulatory profile is valid but no P0 gate has passed', async () => {
    // PLAT-03: a valid PLAT-02 profile satisfies one of twelve gates. On its own
    // it is not readiness, and activation must still refuse.
    mocks.orgFindUnique.mockResolvedValue(pharmacyOrg());
    mocks.regulatoryProfileFindFirst.mockResolvedValue(VALID_PROFILE);
    noReadinessEvidence();

    await expect(
      run('organization.transition', {
        id: 'org_p',
        status: 'ACTIVE',
        reason: 'Attempt pharmacy activation',
      })
    ).rejects.toThrow(/onboarding gates not passed/);
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it('refuses a seeded PASSED gate that the evidence query does not support', async () => {
    // The acceptance criterion of PRD §6.1 PLAT-03, at the command boundary:
    // every gate is claimed PASSED with a full attestation, and the evidence
    // queries do not agree. Activation is refused and the refusal names the
    // gates whose data is missing.
    //
    // The organization here really does hold a compatible pharmacy package and
    // a valid regulatory profile, so COMMERCIAL_PACKAGE and PREMISES_AND_LICENCES
    // pass on their evidence and are absent from the refusal — which is what
    // shows the downgrade is per-gate rather than a blanket rejection.
    mocks.orgFindUnique.mockResolvedValue(pharmacyOrg());
    mocks.regulatoryProfileFindFirst.mockResolvedValue(VALID_PROFILE);
    allGatesClaimedPassed();
    noReadinessEvidence();

    const error = await run('organization.transition', {
      id: 'org_p',
      status: 'ACTIVE',
      reason: 'Attempt pharmacy activation on seeded gates',
    }).catch((thrown: Error) => thrown);

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect((error as Error).message).toMatch(
      /OWNER_AND_ROLE_TEMPLATES, MEDICINE_CATALOG_READINESS, OPENING_STOCK_READINESS, PARTIES_AND_BALANCES/
    );
    expect((error as Error).message).not.toMatch(/COMMERCIAL_PACKAGE|PREMISES_AND_LICENCES/);
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it('refuses when a single evidence-backed gate loses its backing data', async () => {
    mocks.orgFindUnique.mockResolvedValue(pharmacyOrg());
    mocks.regulatoryProfileFindFirst.mockResolvedValue(VALID_PROFILE);
    allGatesClaimedPassed();
    allReadinessEvidence();
    mocks.inventoryLotCount.mockResolvedValue(0);

    await expect(
      run('organization.transition', {
        id: 'org_p',
        status: 'ACTIVE',
        reason: 'Attempt pharmacy activation without opening stock',
      })
    ).rejects.toThrow(/OPENING_STOCK_READINESS/);
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['original premises', { addressLine: '12 Mall Road', city: 'Lahore' }],
    ['relocated premises', { addressLine: '99 Other Road', city: 'Rawalpindi' }],
  ])('requires a bound successor to a legacy placeholder at the %s', async (_case, site) => {
    const legacy = {
      ...VALID_PROFILE,
      isPlaceholder: true,
      jurisdictionRuleSetId: 'pk_pb_placeholder_v1',
      provinceCode: 'PB',
      premises: { label: 'PLACEHOLDER – not a real licence' },
      branch: { ...site, active: true, provinceCode: 'PB' },
    };
    mocks.orgFindUnique.mockResolvedValue(pharmacyOrg());
    mocks.orgUpdate.mockResolvedValue({ id: 'org_p', status: 'ACTIVE' });
    mocks.regulatoryProfileFindFirst.mockResolvedValue(legacy);
    allGatesClaimedPassed();
    allReadinessEvidence();

    const readiness = await evaluatePharmacyReadiness(platformDb as never, 'org_p');
    expect(readiness.ready).toBe(false);
    expect(readiness.blocking).toEqual(['PREMISES_AND_LICENCES']);
    expect(readiness.gates.find(({ gate }) => gate === 'PREMISES_AND_LICENCES')).toMatchObject({
      claimedStatus: 'PASSED',
      status: 'FAILED',
      downgradeReason: 'EVIDENCE_ABSENT',
    });
    const transition = {
      id: 'org_p',
      status: 'ACTIVE',
      reason: 'Activate only with premises-bound regulatory evidence',
    };
    await expect(run('organization.transition', transition)).rejects.toThrow(
      /PROFILE_PREMISES_MISMATCH/
    );
    expect(mocks.orgUpdate).not.toHaveBeenCalled();

    // The append-only upgrade supplies the current branch address and city.
    mocks.regulatoryProfileFindFirst.mockResolvedValue({
      ...legacy,
      premises: { ...site, label: legacy.premises.label },
    });
    await expect(evaluatePharmacyReadiness(platformDb as never, 'org_p')).resolves.toMatchObject({
      ready: true,
      blocking: [],
    });
    await expect(run('organization.transition', transition)).resolves.toBeDefined();
    expect(mocks.orgUpdate).toHaveBeenCalledOnce();
  });

  it('activates once the profile is valid and every P0 gate genuinely passes', async () => {
    mocks.orgFindUnique.mockResolvedValue(pharmacyOrg());
    mocks.orgUpdate.mockResolvedValue({ id: 'org_p', status: 'ACTIVE' });
    mocks.regulatoryProfileFindFirst.mockResolvedValue(VALID_PROFILE);
    allGatesClaimedPassed();
    allReadinessEvidence();

    await expect(
      run('organization.transition', {
        id: 'org_p',
        status: 'ACTIVE',
        reason: 'Regulatory checks and onboarding gates complete',
      })
    ).resolves.toBeDefined();
    expect(mocks.orgUpdate).toHaveBeenCalledOnce();
  });
});

// DEV-905 (owner decision, 18 Nov): a super admin approves a pharmacy by hand, whatever
// its state. Unmet checks are information the operator must confirm by name; they are
// recorded with the approval. These tests run the exact commands the console sends.
describe('pharmacy approval by a super admin (DEV-905)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function readyPharmacy() {
    mocks.orgFindUnique.mockResolvedValue(pharmacyOrg());
    mocks.orgUpdate.mockImplementation(async ({ data }: { data: object }) => ({
      ...pharmacyOrg(),
      ...data,
    }));
    mocks.regulatoryProfileFindFirst.mockResolvedValue(VALID_PROFILE);
    allGatesClaimedPassed();
    allReadinessEvidence();
  }

  /** No regulatory profile, no qualified person, no onboarding work at all. */
  function bareOnboardingPharmacy(overrides: Record<string, unknown> = {}) {
    mocks.orgFindUnique.mockResolvedValue({ ...pharmacyOrg(), ...overrides });
    mocks.orgUpdate.mockImplementation(async ({ data }: { data: object }) => ({
      ...pharmacyOrg(),
      ...overrides,
      ...data,
    }));
    mocks.regulatoryProfileFindFirst.mockResolvedValue(null);
    noReadinessEvidence();
  }

  const BARE_UNMET = [
    'ORG_TYPE',
    'LEGAL_BUSINESS',
    'LAUNCH_JURISDICTION',
    'PREMISES_AND_LICENCES',
    'BRANCHES_AND_LOCATIONS',
    'OWNER_AND_ROLE_TEMPLATES',
    'MEDICINE_CATALOG_READINESS',
    'OPENING_STOCK_READINESS',
    'PARTIES_AND_BALANCES',
    'DEVICES_AND_DOCUMENTS',
    'READINESS_AND_PARALLEL_RUN',
  ];

  it('approves a ready pharmacy, makes it active and records who, when and the note', async () => {
    readyPharmacy();
    const command = pharmacyApprovalCommand('org_p', '  Licence and stock reviewed on call.  ');

    await expect(run(command.action, command.payload)).resolves.toBeDefined();

    expect(mocks.orgUpdate).toHaveBeenCalledOnce();
    expect(mocks.orgUpdate).toHaveBeenCalledWith({
      where: { id: 'org_p' },
      data: expect.objectContaining({
        status: 'ACTIVE',
        activatedAt: expect.any(Date),
        platformApprovedAt: expect.any(Date),
        platformApprovedById: 'op_1',
        platformApprovalNote: 'Licence and stock reviewed on call.',
        platformApprovalUnmetChecks: [],
      }),
    });
    const reason = `${PHARMACY_APPROVAL_REASON} Note: Licence and stock reviewed on call.`;
    expect(platformDb.organizationLifecycleEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org_p',
        action: 'ACTIVATED',
        fromStatus: 'ONBOARDING',
        toStatus: 'ACTIVE',
        reason,
        actorId: 'op_1',
      }),
    });
    expect(mocks.auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actorPlatformUserId: 'op_1',
          action: 'organization.pharmacy.approve',
          reason,
          before: { status: 'ONBOARDING', platformApproved: false },
          after: expect.objectContaining({
            status: 'ACTIVE',
            platformApproved: true,
            approval: expect.objectContaining({
              approvedById: 'op_1',
              note: 'Licence and stock reviewed on call.',
              unmetChecks: [],
            }),
          }),
        }),
      })
    );
  });

  it('refuses to approve past unmet checks the operator has not confirmed', async () => {
    bareOnboardingPharmacy();
    const command = pharmacyApprovalCommand('org_p', 'Approving early');

    const error = await run(command.action, command.payload).catch((thrown: Error) => thrown);

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect((error as Error).message).toMatch(/Confirm the checks this pharmacy does not meet/);
    expect((error as Error).message).toMatch(/Premises and licences \(PREMISES_AND_LICENCES\)/);
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
    expect(platformDb.organizationLifecycleEvent.create).not.toHaveBeenCalled();
    expect(platformDb.notification.createMany).not.toHaveBeenCalled();
  });

  it('notifies each owner and administrator of the approved pharmacy once, and no other business', async () => {
    readyPharmacy();
    const ownerRole = { organizationId: 'org_p', key: 'owner', isSystem: true };
    const users = [
      {
        id: 'owner',
        organizationId: 'org_p',
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        organizationRole: ownerRole,
      },
      {
        id: 'admin_owner',
        organizationId: 'org_p',
        role: 'ADMIN',
        status: 'ACTIVE',
        organizationRole: ownerRole,
      },
      { id: 'admin', organizationId: 'org_p', role: 'ADMIN', status: 'ON_LEAVE' },
      { id: 'staff', organizationId: 'org_p', role: 'EMPLOYEE', status: 'ACTIVE' },
      { id: 'inactive_admin', organizationId: 'org_p', role: 'ADMIN', status: 'INACTIVE' },
      { id: 'other_admin', organizationId: 'org_other', role: 'ADMIN', status: 'ACTIVE' },
      {
        id: 'other_owner',
        organizationId: 'org_other',
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        organizationRole: { ...ownerRole, organizationId: 'org_other' },
      },
    ];
    const matches = (record: Record<string, unknown>, where: Record<string, unknown>): boolean =>
      Object.entries(where).every(([key, value]) => {
        if (key === 'OR' && Array.isArray(value))
          return value.some((predicate) => matches(record, predicate));
        if (value && typeof value === 'object' && 'in' in value && Array.isArray(value.in))
          return value.in.includes(record[key]);
        if (value && typeof value === 'object')
          return (
            Boolean(record[key]) &&
            matches(record[key] as Record<string, unknown>, value as Record<string, unknown>)
          );
        return record[key] === value;
      });
    mocks.userFindMany.mockImplementationOnce(async (args?: { where: Record<string, unknown> }) =>
      users
        .filter((user) => matches(user, args?.where ?? {}))
        .map(({ id }) => ({ id, name: id, email: `${id}@example.test` }))
    );

    const command = pharmacyApprovalCommand('org_p');
    const approved = await run(command.action, command.payload);
    mocks.orgFindUnique.mockResolvedValue(approved);
    await expect(run(command.action, command.payload)).rejects.toThrow(/already approved/);

    expect(platformDb.notification.createMany).toHaveBeenCalledExactlyOnceWith({
      data: ['owner', 'admin_owner', 'admin'].map((userId) => ({
        organizationId: 'org_p',
        userId,
        type: 'pharmacy_approved',
        title: 'Pharmacy approved',
        message: 'Your pharmacy is approved. You can start selling.',
        entityType: 'Link',
        entityId: '/pharmacy/counter',
      })),
    });
  });

  it('does not send a late notification for a pharmacy already approved before the change', async () => {
    bareOnboardingPharmacy({ status: 'ACTIVE', platformApprovedAt: new Date('2026-11-18') });
    const command = pharmacyApprovalCommand('org_p', null, BARE_UNMET);
    await expect(run(command.action, command.payload)).rejects.toThrow(/already approved/);
    expect(platformDb.notification.createMany).not.toHaveBeenCalled();
  });

  it('refuses a confirmation that names a different list of checks', async () => {
    bareOnboardingPharmacy();
    const command = pharmacyApprovalCommand('org_p', null, BARE_UNMET.slice(1));

    await expect(run(command.action, command.payload)).rejects.toThrow(
      /Confirm the checks this pharmacy does not meet/
    );
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it('approves a pharmacy with no profile, no pharmacist and no onboarding once the checks are confirmed', async () => {
    bareOnboardingPharmacy();
    const command = pharmacyApprovalCommand('org_p', 'Owner instruction', BARE_UNMET);

    await expect(run(command.action, command.payload)).resolves.toBeDefined();

    const update = mocks.orgUpdate.mock.calls[0]![0] as {
      data: { platformApprovalUnmetChecks: Array<{ key: string; label: string }> };
    };
    expect(update.data).toMatchObject({ status: 'ACTIVE', platformApprovedById: 'op_1' });
    expect(update.data.platformApprovalUnmetChecks.map((check) => check.key)).toEqual(BARE_UNMET);
    expect(update.data.platformApprovalUnmetChecks[3]).toEqual({
      key: 'PREMISES_AND_LICENCES',
      label: 'Premises and licences (PREMISES_AND_LICENCES)',
    });
    expect(platformDb.organizationLifecycleEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'ACTIVATED',
        toStatus: 'ACTIVE',
        metadata: { platformApproval: true, unmetChecks: BARE_UNMET },
      }),
    });
    // The audit ledger lists the checks that were not met at that moment.
    expect(mocks.auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'organization.pharmacy.approve',
          after: expect.objectContaining({
            approval: expect.objectContaining({
              unmetChecks: expect.arrayContaining([
                {
                  key: 'PREMISES_AND_LICENCES',
                  label: 'Premises and licences (PREMISES_AND_LICENCES)',
                },
              ]),
            }),
          }),
        }),
      })
    );
  });

  it('names a missing base activation gate among the unmet checks', async () => {
    bareOnboardingPharmacy({ deployments: [] });
    const command = pharmacyApprovalCommand('org_p', null, [
      'production_deployment',
      ...BARE_UNMET,
    ]);

    await expect(run(command.action, command.payload)).resolves.toBeDefined();
    expect(mocks.orgUpdate).toHaveBeenCalledOnce();
  });

  it('approves an active pharmacy without changing its lifecycle state', async () => {
    bareOnboardingPharmacy({ status: 'ACTIVE', activatedAt: new Date('2026-10-01') });
    const command = pharmacyApprovalCommand('org_p', null, BARE_UNMET);

    await expect(run(command.action, command.payload)).resolves.toBeDefined();
    const update = mocks.orgUpdate.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(update.data).not.toHaveProperty('status');
    expect(update.data.platformApprovedAt).toBeInstanceOf(Date);
    expect(platformDb.organizationLifecycleEvent.create).not.toHaveBeenCalled();
  });

  it.each(['SUSPENDED', 'TERMINATED', 'PROSPECT'])(
    'refuses to approve a %s pharmacy',
    async (status) => {
      bareOnboardingPharmacy({ status });
      const command = pharmacyApprovalCommand('org_p', null, BARE_UNMET);

      await expect(run(command.action, command.payload)).rejects.toThrow(/cannot be approved/);
      expect(mocks.orgUpdate).not.toHaveBeenCalled();
    }
  );

  it('refuses a second approval and an organization that is not a pharmacy', async () => {
    bareOnboardingPharmacy({ platformApprovedAt: new Date('2026-11-18') });
    let command = pharmacyApprovalCommand('org_p', null, BARE_UNMET);
    await expect(run(command.action, command.payload)).rejects.toThrow(/already approved/);

    bareOnboardingPharmacy({ vertical: 'RESTAURANT' });
    command = pharmacyApprovalCommand('org_p', null, BARE_UNMET);
    await expect(run(command.action, command.payload)).rejects.toThrow(
      /Only a pharmacy organization can be approved/
    );
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['approve', () => pharmacyApprovalCommand('org_p')],
    ['withdraw', () => pharmacyApprovalWithdrawCommand('org_p', 'Licence was never issued')],
  ])(
    'refuses to %s for an operator without the lifecycle permission, before any work',
    async (_kind, build) => {
      vi.mocked(assertPlatformCapability).mockImplementationOnce(() => {
        throw new PlatformSecurityError('You do not have permission for this action.', 403);
      });
      mocks.orgFindUnique.mockResolvedValue(pharmacyOrg());
      const command = build();

      await expect(
        executePlatformCommand(
          { id: 'op_2', role: 'OPERATIONS' } as never,
          command.action,
          command.payload,
          request
        )
      ).rejects.toMatchObject({ status: 403 });
      expect(assertPlatformCapability).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'OPERATIONS' }),
        'organizations:security:write'
      );
      expect(mocks.orgFindUnique).not.toHaveBeenCalled();
      expect(mocks.orgUpdate).not.toHaveBeenCalled();
    }
  );

  it('approves, then withdraws: the pharmacy returns to onboarding and the gates refuse it again', async () => {
    // A stateful organization row, so the withdrawal reads what the approval wrote.
    let row: Record<string, unknown> = { ...pharmacyOrg(), timezone: 'Asia/Karachi' };
    mocks.orgFindUnique.mockImplementation(async () => row);
    mocks.orgUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      row = { ...row, ...data };
      return row;
    });
    mocks.regulatoryProfileFindFirst.mockResolvedValue(null);
    noReadinessEvidence();
    const gate = {
      organization: { findUnique: async () => row },
      branchRegulatoryProfile: { findFirst: async () => null },
    };
    const sale = { name: 'pharmacy.sale.create' };

    // Not approved: refused exactly as before.
    expect(await storedPharmacyOperationDenial(gate as never, 'org_p', 'branch-p', sale)).toBe(
      'ORGANIZATION_NOT_ACTIVE'
    );

    const approve = pharmacyApprovalCommand('org_p', 'Owner instruction', BARE_UNMET);
    await run(approve.action, approve.payload);
    expect(row).toMatchObject({ status: 'ACTIVE' });
    expect(row.activatedAt).toEqual(row.platformApprovedAt);
    // Approved: the pharmacy with no profile and no pharmacist may operate.
    expect(
      await storedPharmacyOperationDenial(gate as never, 'org_p', 'branch-p', sale)
    ).toBeNull();

    vi.mocked(platformDb.organizationLifecycleEvent.create).mockClear();
    const withdraw = pharmacyApprovalWithdrawCommand('org_p', 'Licence was never issued');
    await run(withdraw.action, withdraw.payload);

    expect(row).toMatchObject({
      status: 'ONBOARDING',
      activatedAt: null,
      platformApprovedAt: null,
      platformApprovedById: null,
    });
    expect(platformDb.organizationLifecycleEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        fromStatus: 'ACTIVE',
        toStatus: 'ONBOARDING',
        reason: 'Licence was never issued',
        actorId: 'op_1',
        metadata: { platformApproval: true, operation: 'WITHDRAWN' },
      }),
    });
    expect(mocks.auditCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'organization.pharmacy.approval.withdraw',
          after: expect.objectContaining({ status: 'ONBOARDING', returnedToOnboarding: true }),
        }),
      })
    );
    // Withdrawn: the organization-level gate refuses it again, and activation by the
    // lifecycle form is held to every check once more.
    expect(await storedPharmacyOperationDenial(gate as never, 'org_p', 'branch-p', sale)).toBe(
      'ORGANIZATION_NOT_ACTIVE'
    );
    await expect(
      run('organization.transition', {
        id: 'org_p',
        status: 'ACTIVE',
        reason: 'Try to activate without the checks',
      })
    ).rejects.toThrow(/PROFILE_MISSING/);
  });

  it('withdraws an approval from a pharmacy activated through the normal checks without demoting it', async () => {
    const approvedAt = new Date('2026-11-18T09:00:00.000Z');
    bareOnboardingPharmacy({
      status: 'ACTIVE',
      // Activated through the normal checks long before the approval.
      activatedAt: new Date('2026-10-01T09:00:00.000Z'),
      platformApprovedAt: approvedAt,
      platformApprovedById: 'op_1',
      platformApprovalNote: 'Owner instruction',
      platformApprovalUnmetChecks: [{ key: 'PREMISES_AND_LICENCES', label: 'Premises' }],
    });
    const command = pharmacyApprovalWithdrawCommand('org_p', '  Licence was never issued  ');

    await expect(run(command.action, command.payload)).resolves.toBeDefined();

    expect(mocks.orgUpdate).toHaveBeenCalledWith({
      where: { id: 'org_p' },
      data: {
        platformApprovedAt: null,
        platformApprovedById: null,
        platformApprovalNote: null,
        platformApprovalUnmetChecks: expect.anything(),
      },
    });
    expect(mocks.auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actorPlatformUserId: 'op_1',
          action: 'organization.pharmacy.approval.withdraw',
          reason: 'Licence was never issued',
          before: expect.objectContaining({
            platformApproved: true,
            approval: expect.objectContaining({
              approvedAt: approvedAt.toISOString(),
              note: 'Owner instruction',
            }),
          }),
          after: expect.objectContaining({
            status: 'ACTIVE',
            platformApproved: false,
            returnedToOnboarding: false,
          }),
        }),
      })
    );
    expect(platformDb.organizationLifecycleEvent.create).not.toHaveBeenCalled();
  });

  it('refuses to withdraw an approval that does not exist', async () => {
    bareOnboardingPharmacy();
    const command = pharmacyApprovalWithdrawCommand('org_p', 'Nothing to withdraw here');

    await expect(run(command.action, command.payload)).rejects.toThrow(/no approval to withdraw/);
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });

  it('lets an approved pharmacy resume to ACTIVE without the activation checks', async () => {
    bareOnboardingPharmacy({
      status: 'SUSPENDED',
      platformApprovedAt: new Date('2026-11-18T09:00:00.000Z'),
    });

    await expect(
      run('organization.transition', {
        id: 'org_p',
        status: 'ACTIVE',
        reason: 'Payment received, resume trading',
      })
    ).resolves.toBeDefined();
    expect(mocks.orgUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'ACTIVE' }) })
    );
  });

  it('still refuses the same resume for a pharmacy that is not approved', async () => {
    bareOnboardingPharmacy({ status: 'SUSPENDED', platformApprovedAt: null });

    await expect(
      run('organization.transition', {
        id: 'org_p',
        status: 'ACTIVE',
        reason: 'Payment received, resume trading',
      })
    ).rejects.toThrow(/PROFILE_MISSING/);
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
  });
});

describe('organization.user', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Failure audits resolve any submitted organization id independently.
    mocks.organizationExists.mockResolvedValue([]);
    // DEV-959B: the pharmacy access guard on this command runs on a real database in
    // tests/pharmacy-member-sub-roles.db.test.ts; these department checks use a non-pharmacy tenant.
    mocks.orgFindUnique.mockResolvedValue({ id: 'org_1', vertical: 'AGENCY' });
    mocks.userFindUnique.mockResolvedValue({
      id: 'user_1',
      organizationId: 'org_1',
      department: 'OLD',
    });
    mocks.userUpdate.mockImplementation(async ({ data }) => ({
      id: 'user_1',
      organizationId: 'org_1',
      ...data,
    }));
  });

  it.each(['DISPENSARY', 'KITCHEN', 'ENGINEERING', 'CUSTOM_TEAM'])(
    'accepts active configured department %s',
    async (department) => {
      mocks.departmentFindFirst.mockResolvedValue({ id: 'dept_1' });
      await run('organization.user', { id: 'user_1', department });
      expect(mocks.departmentFindFirst).toHaveBeenCalledWith({
        where: { organizationId: 'org_1', key: department, active: true },
        select: { id: true },
      });
      expect(mocks.userUpdate).toHaveBeenCalledWith({
        where: { id: 'user_1' },
        data: expect.objectContaining({ department }),
      });
    }
  );

  it.each(['FOREIGN_TEAM', 'INACTIVE_TEAM', 'UNKNOWN_TEAM'])(
    'rejects unavailable department %s before writing',
    async (department) => {
      mocks.departmentFindFirst.mockResolvedValue(null);
      await expect(
        run('organization.user', {
          id: 'user_1',
          department,
          status: 'ACTIVE',
          organizationId: 'foreign_org',
        })
      ).rejects.toThrow('Invalid organization department.');
      expect(mocks.departmentFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: 'org_1', key: department, active: true },
        })
      );
      expect(mocks.seatLock).not.toHaveBeenCalled();
      expect(mocks.userUpdate).not.toHaveBeenCalled();
    }
  );

  it('preserves department when omitted', async () => {
    await run('organization.user', { id: 'user_1', title: 'Manager' });
    expect(mocks.departmentFindFirst).not.toHaveBeenCalled();
    expect(mocks.seatLock).not.toHaveBeenCalled();
    expect(mocks.userUpdate).toHaveBeenCalled();
  });

  describe('seat reservations', () => {
    beforeEach(() => {
      mocks.seatLock.mockResolvedValue([{ id: 'org_1', seatLimit: 1, platformAdmin: 'true' }]);
      mocks.userFindFirst.mockResolvedValue({ status: 'INACTIVE' });
      mocks.seatContracts.mockResolvedValue({ _max: { seatLimit: null } });
      mocks.seatCount.mockResolvedValue(1);
    });

    it.each(['ACTIVE', 'ON_LEAVE', 'INVITED'])(
      'refuses a new %s seat at capacity even when the pre-lock read was active',
      async (status) => {
        mocks.userFindUnique.mockResolvedValueOnce({
          id: 'user_1',
          organizationId: 'org_1',
          status: 'ACTIVE',
        });
        await expect(run('organization.user', { id: 'user_1', status })).rejects.toMatchObject({
          name: 'PlatformSecurityError',
          status: 409,
          message: 'Seat limit reached (1/1).',
        });
        expect(mocks.userUpdate).not.toHaveBeenCalled();
        expect(mocks.auditCreate).toHaveBeenCalledExactlyOnceWith({
          data: expect.objectContaining({
            action: 'organization.user',
            success: false,
            error: 'Platform command transaction failed.',
          }),
        });
      }
    );

    it('uses the stored tenant and its higher contract limit before activating and auditing', async () => {
      mocks.seatContracts.mockResolvedValueOnce({ _max: { seatLimit: 2 } });
      await run('organization.user', {
        id: 'user_1',
        status: 'ACTIVE',
        organizationId: 'other_org',
      });
      expect(mocks.seatLock).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'org_1');
      expect(mocks.seatLock).toHaveBeenCalledBefore(mocks.userFindFirst);
      expect(mocks.userFindFirst).toHaveBeenCalledWith({
        where: { id: 'user_1', organizationId: 'org_1' },
        select: { status: true },
      });
      expect(mocks.seatCount).toHaveBeenCalledBefore(mocks.userUpdate);
      expect(mocks.userUpdate).toHaveBeenCalledBefore(mocks.auditCreate);
      expect(mocks.auditCreate).toHaveBeenCalledExactlyOnceWith({
        data: expect.objectContaining({
          action: 'organization.user',
          organizationId: 'org_1',
          targetId: 'user_1',
          success: true,
          after: expect.objectContaining({ status: 'ACTIVE' }),
        }),
      });
    });

    it('reuses the occupied invitation when activating at the limit', async () => {
      mocks.userFindFirst.mockResolvedValueOnce({ status: 'INVITED' });
      await run('organization.user', { id: 'user_1', status: 'ACTIVE' });
      expect(mocks.seatLock).toHaveBeenCalledBefore(mocks.userUpdate);
      expect(mocks.seatCount).not.toHaveBeenCalled();
      expect(mocks.userUpdate).toHaveBeenCalledWith({
        where: { id: 'user_1' },
        data: { status: 'ACTIVE', tokenVersion: undefined },
      });
    });

    it('keeps deactivation available and revokes sessions even when full', async () => {
      await run('organization.user', { id: 'user_1', status: 'INACTIVE' });
      expect(mocks.seatLock).not.toHaveBeenCalled();
      expect(mocks.userUpdate).toHaveBeenCalledWith({
        where: { id: 'user_1' },
        data: { status: 'INACTIVE', tokenVersion: { increment: 1 } },
      });
    });

    it('does not turn an unexpected lock failure into a seat-limit refusal', async () => {
      const failure = new Error('Lock failed');
      mocks.seatLock.mockRejectedValueOnce(failure);
      await expect(run('organization.user', { id: 'user_1', status: 'ACTIVE' })).rejects.toBe(
        failure
      );
      expect(mocks.userUpdate).not.toHaveBeenCalled();
    });
  });
});
