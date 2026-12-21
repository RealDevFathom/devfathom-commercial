import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

/**
 * DEV-277: the "Approved by" picker on Goods in lists exactly the people the server
 * would accept for the chosen branch, and says in plain words who to ask when nobody
 * can approve. The controlled-medicine "Qualified person" picker is a different list.
 */

const mocks = vi.hoisted(() => ({
  resolveTenantActor: vi.fn(),
  createTRPCContext: vi.fn(),
  hasModule: vi.fn(),
  createCaller: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.resolveTenantActor }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.createTRPCContext }));
vi.mock('@/lib/entitlements', () => ({ hasModule: mocks.hasModule }));
vi.mock('@/server/routers/pharmacy-supplier-compliance', () => ({
  pharmacySupplierComplianceRouter: {
    createCaller: () => ({
      policy: async () => ({
        policy: {
          checksEnabled: true,
          version: 0,
          source: 'DEFAULT',
          updatedAt: null,
          updatedByName: null,
        },
        canManage: false,
        warningVersion: 'supplier-compliance-off@1',
      }),
      history: async () => [],
      skips: async () => [],
    }),
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn(), useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/server/routers/pharmacy-purchasing', () => ({
  pharmacyPurchasingRouter: { createCaller: mocks.createCaller },
}));

import ReceivingPage from './page';

const actor = {
  session: { expires: '2099-01-01', user: { id: 'user-1', organizationId: 'org-1' } },
  organization: { id: 'org-1', slug: 'acme', status: 'ACTIVE' },
  support: null,
};

const context = {
  session: actor.session,
  organization: actor.organization,
  entitlements: { organizationId: 'org-1', enabledModules: ['pharmacy-procurement'] },
  db: {
    organization: { findFirst: vi.fn().mockResolvedValue({ requireApprovalAuthenticator: false }) },
    user: {
      findUnique: vi.fn().mockResolvedValue({
        organizationRole: {
          permissions: ['pharmacy.procurement', 'pharmacy:procurement-approve'].map(
            (capability) => ({ capability, effect: 'ALLOW' })
          ),
        },
        permissionOverrides: [],
      }),
    },
  },
};

const person = (id: string, name: string) => ({ id, name, email: `${id}@example.test` });

function workspace(procurementApprovers: unknown[]) {
  return {
    branches: [
      {
        id: 'branch-1',
        code: 'MAIN',
        name: 'Main branch',
        city: 'Karachi',
        defaultStockLocationId: 'loc-1',
      },
    ],
    stockLocations: [
      {
        id: 'loc-1',
        branchId: 'branch-1',
        code: 'SHELF',
        name: 'Front shelf',
        kind: 'STORE',
        coldChain: false,
      },
    ],
    medicines: [],
    suppliers: [],
    // The clinical witness list: people who may dispense. Deliberately different.
    approvers: [person('dispenser', 'Dina Dispenser')],
    procurementApprovers,
  };
}

function stubCaller(procurementApprovers: unknown[]) {
  return {
    workspace: vi.fn().mockResolvedValue(workspace(procurementApprovers)),
    suppliers: vi.fn().mockResolvedValue([]),
    requisitions: vi.fn().mockResolvedValue([]),
    purchaseOrders: vi.fn().mockResolvedValue([]),
    goodsReceipts: vi.fn().mockResolvedValue([]),
    receivingExceptionQueue: vi.fn().mockResolvedValue([]),
    receiptDebitNotes: vi.fn().mockResolvedValue([]),
    purchaseReturns: vi.fn().mockResolvedValue([]),
    legacySupplierDispatches: vi.fn().mockResolvedValue(null),
    returnableLots: vi.fn().mockResolvedValue([]),
    supplierCredits: vi.fn().mockResolvedValue([]),
    receivedAgainstOrder: vi.fn().mockResolvedValue({}),
    lotsFromReceipt: vi.fn().mockResolvedValue([]),
    compareQuotes: vi.fn().mockResolvedValue({ ranking: [] }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.hasModule.mockImplementation((entitlements: { enabledModules: string[] }, module: string) =>
    entitlements.enabledModules.includes(module)
  );
  mocks.resolveTenantActor.mockResolvedValue(actor);
  mocks.createTRPCContext.mockResolvedValue(context);
});

const params = Promise.resolve({ branch: 'branch-1' });
const optionValues = (name: string) =>
  Array.from(document.querySelectorAll<HTMLOptionElement>(`select[name="${name}"] option`))
    .map((option) => option.value)
    .filter(Boolean);

describe('Goods in "Approved by" picker (DEV-277)', () => {
  it('lists only people assigned to the chosen branch, never the receiver, never the dispense-only list', async () => {
    mocks.createCaller.mockReturnValue(
      stubCaller([
        { ...person('here', 'Hina Here'), branchIds: ['branch-1'] },
        { ...person('elsewhere', 'Esa Elsewhere'), branchIds: ['branch-2'] },
        { ...person('user-1', 'Me Receiver'), branchIds: ['branch-1'] },
      ])
    );
    render(await ReceivingPage({ searchParams: params }));
    expect(optionValues('bypassApprovedByUserId')).toEqual(['here']);
    expect(optionValues('bypassApprovedByUserId')).not.toContain('dispenser');
  });

  it('lets a sole owner approve their own purchase at a branch the server allows it', async () => {
    mocks.createCaller.mockReturnValue(
      stubCaller([
        {
          ...person('user-1', 'Olivia Owner'),
          branchIds: ['branch-1'],
          soloBranchIds: ['branch-1'],
        },
      ])
    );
    render(await ReceivingPage({ searchParams: params }));
    expect(optionValues('bypassApprovedByUserId')).toEqual(['user-1']);
  });

  it('leaves the controlled-medicine witness list on its own rule', async () => {
    mocks.createCaller.mockReturnValue(
      stubCaller([{ ...person('here', 'Hina Here'), branchIds: ['branch-1'] }])
    );
    render(await ReceivingPage({ searchParams: params }));
    expect(optionValues('directQualifiedPersonUserId')).toEqual(['dispenser']);
  });

  it('says in plain words who can approve and who to ask when nobody can', async () => {
    mocks.createCaller.mockReturnValue(
      stubCaller([{ ...person('elsewhere', 'Esa Elsewhere'), branchIds: ['branch-2'] }])
    );
    render(await ReceivingPage({ searchParams: params }));
    expect(
      screen.getByRole('heading', { name: 'No authorized approver is available' })
    ).toBeDefined();
    const detail = screen.getByText(/Nobody at this branch can approve a purchase right now/);
    expect(detail.textContent).toMatch(/Ask the pharmacy owner/);
    expect(detail.textContent).not.toMatch(/procurement|pharmacy:|capabilit|permission/i);
    expect(screen.getByRole('link', { name: /Invite a colleague/ }).getAttribute('href')).toBe(
      '/team'
    );
    expect(document.querySelector('select[name="bypassApprovedByUserId"]')).toBeNull();
  });
});
