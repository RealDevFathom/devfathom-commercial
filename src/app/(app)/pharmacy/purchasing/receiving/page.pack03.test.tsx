import { Children, isValidElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';

import { PurchasingActionForm } from '../_components/action-form';

/**
 * QA pack 03: the Goods in page. Each test pins one defect from the December QA pass.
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
// DEV-753: the owner policy router, at its default (checks on, not the owner).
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

function contextStub(
  enabledModules = ['pharmacy-procurement'],
  // PR J: the returns board also needs financial report access (Manager + Finance).
  grants: readonly string[] = [
    'pharmacy.procurement',
    'pharmacy:procurement-approve',
    'reports:financial',
  ]
) {
  return {
    session: actor.session,
    organization: actor.organization,
    entitlements: { organizationId: 'org-1', enabledModules },
    db: {
      organization: {
        findFirst: vi.fn().mockResolvedValue({ requireApprovalAuthenticator: false }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          organizationRole: {
            permissions: grants.map((capability) => ({ capability, effect: 'ALLOW' })),
          },
          permissionOverrides: [],
        }),
      },
    },
  };
}

const licensedSupplier = {
  id: 'sup-ok',
  name: 'Karachi Distributors',
  legalName: 'Karachi Distributors (Pvt) Ltd',
  authorized: true,
  active: true,
  serviceArea: 'Karachi South',
  contactName: 'Ayesha',
  contactPhone: '0300-0000000',
  paymentTermsDays: 30,
  creditLimitMinor: 500_000,
  eligibility: { orderable: true as const, reason: null },
  governingLicence: {
    id: 'lic-1',
    licenceType: 'Drug sale licence',
    licenceNumber: 'DSL-1',
    issuingAuthority: 'DRAP',
    issuedAt: new Date('2026-01-01T00:00:00.000Z'),
    expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    evidenceUri: null,
    verified: true,
    recordedByUserId: null,
    superseded: false,
    daysToExpiry: 300,
  },
  licences: [],
};

const lapsedSupplier = {
  ...licensedSupplier,
  id: 'sup-lapsed',
  name: 'Lahore Wholesale',
  authorized: true,
  eligibility: { orderable: false as const, reason: 'NO_VALID_LICENCE' as const },
  governingLicence: null,
  licences: [],
};

const workspace = {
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
    {
      id: 'loc-q',
      branchId: 'branch-1',
      code: 'QUAR',
      name: 'Quarantine',
      kind: 'QUARANTINE',
      coldChain: false,
    },
  ],
  medicines: [
    {
      id: 'med-1',
      productName: 'Amoxicillin 500mg',
      brandName: null,
      coldChain: false,
      controlled: false,
      packs: [
        {
          packLevelId: 'pack-1',
          level: 'STRIP',
          presentation: 'Capsule, 10 per strip',
          canonicalUnitsPerPack: 10,
          conversionLabel: '1 STRIP = 10 units',
        },
      ],
    },
  ],
  suppliers: [licensedSupplier, lapsedSupplier],
  approvers: [{ id: 'user-2', name: 'Bilal', email: 'bilal@example.test' }],
  procurementApprovers: [
    { id: 'user-2', name: 'Bilal', email: 'bilal@example.test', branchIds: ['branch-1'] },
  ],
};

function callerStub(overrides: Record<string, unknown> = {}) {
  return {
    workspace: vi.fn().mockResolvedValue(workspace),
    suppliers: vi.fn().mockResolvedValue([licensedSupplier, lapsedSupplier]),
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
    resolveScan: vi.fn(),
    compareQuotes: vi.fn().mockResolvedValue({ ranking: [] }),
    landedCost: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.hasModule.mockImplementation((entitlements: { enabledModules: string[] }, module: string) =>
    entitlements.enabledModules.includes(module)
  );
  mocks.resolveTenantActor.mockResolvedValue(actor);
  mocks.createTRPCContext.mockResolvedValue(contextStub());
  mocks.createCaller.mockReturnValue(callerStub());
});

const params = (query: Record<string, string> = {}) => Promise.resolve(query);

function findAction(node: ReactNode, name: string): (form: FormData) => Promise<string> {
  let found: ((form: FormData) => Promise<string>) | undefined;
  function visit(children: ReactNode) {
    Children.forEach(children, (child) => {
      if (
        !isValidElement<{ action?: (form: FormData) => Promise<string>; children?: ReactNode }>(
          child
        )
      )
        return;
      if (child.type === PurchasingActionForm && child.props.action?.name === name)
        found = child.props.action;
      visit(child.props.children);
    });
  }
  visit(node);
  if (!found) throw new Error(`Missing action ${name}`);
  return found;
}

function directForm() {
  const form = new FormData();
  form.set('branchId', 'branch-1');
  form.set('directReference', 'GRN-D1');
  form.set('supplierId', 'sup-ok');
  form.set('directInvoiceRef', 'INV-D1');
  form.set('directInvoiceDate', '2026-12-01');
  form.set('directWarranty', 'WAR-1');
  form.set('directReceivedAt', '2026-12-01');
  form.set('bypassReason', 'Urgent');
  form.set('bypassApprovedByUserId', 'user-2');
  form.set('bypassApprovalPin', '123456');
  form.set('directPack-0', 'med-1|pack-1|10');
  form.set('batchNumber:d0', 'AB-12');
  form.set('printedExpiry:d0', '2027-12-08');
  form.set('printedMrp:d0', '25.00');
  form.set('receivedPacks:d0', '1');
  form.set('invoicedPrice:d0', '10.00');
  form.set('stockLocation:d0', 'loc-1');
  return form;
}

describe('Goods in direct purchase (QA pack 03)', () => {
  it('starts the expiry precision on the exact day and the location on the branch default', async () => {
    render(await ReceivingPage({ searchParams: params({ branch: 'branch-1' }) }));
    const precision = document.querySelector<HTMLSelectElement>('[name="expiryPrecision:d0"]')!;
    expect(precision.value).toBe('DAY');
    const location = document.querySelector<HTMLSelectElement>('[name="stockLocation:d0"]')!;
    expect(location.value).toBe('loc-1');
  });

  it('stores a typed day as an exact day, not month-end', async () => {
    const write = vi.fn().mockResolvedValue({ id: 'gr-1', reference: 'GRN-D1' });
    mocks.createCaller.mockReturnValue(callerStub({ createGoodsReceipt: write }));
    const action = findAction(
      await ReceivingPage({ searchParams: params({ branch: 'branch-1' }) }),
      'receiveDirect'
    );
    const form = directForm();
    form.set('expiryPrecision:d0', 'DAY');
    await action(form);
    expect(write.mock.calls[0]![0].lines[0]).toMatchObject({ expiryPrecision: 'DAY' });
  });

  it('asks which shelf when a line has none, naming the line', async () => {
    const write = vi.fn();
    mocks.createCaller.mockReturnValue(callerStub({ createGoodsReceipt: write }));
    const action = findAction(
      await ReceivingPage({ searchParams: params({ branch: 'branch-1' }) }),
      'receiveDirect'
    );
    const form = directForm();
    form.set('stockLocation:d0', '');
    const result = new URL(await action(form), 'https://workspace.test');
    expect(write).not.toHaveBeenCalled();
    expect(result.searchParams.get('notice')).toBe('Line 1: choose where to receive into.');
    expect(result.searchParams.get('outcome')).toBe('rejected');
  });

  it('puts "Approved by" and the code just above the submit button', async () => {
    render(await ReceivingPage({ searchParams: params({ branch: 'branch-1' }) }));
    const form = screen
      .getByRole('button', { name: 'File direct purchase (draft)' })
      .closest('form')!;
    const order = Array.from(
      form.querySelectorAll(
        '[name="bypassApprovedByUserId"], [name="bypassApprovalPin"], [name="directPack-0"], [name="directNote"]'
      )
    ).map((control) => control.getAttribute('name'));
    expect(order).toEqual([
      'directPack-0',
      'directNote',
      'bypassApprovedByUserId',
      'bypassApprovalPin',
    ]);
  });

  it('says an expired approver code has expired, on the code field', async () => {
    const write = vi.fn().mockResolvedValue({ blocked: 'This purchase was not approved.' });
    mocks.createCaller.mockReturnValue(callerStub({ createGoodsReceipt: write }));
    const { APPROVAL_BLOCKED } = await import('@/lib/pharmacy/purchase-approval');
    write.mockResolvedValue({ blocked: APPROVAL_BLOCKED });
    const action = findAction(
      await ReceivingPage({ searchParams: params({ branch: 'branch-1' }) }),
      'receiveDirect'
    );
    const result = new URL(await action(directForm()), 'https://workspace.test');
    expect(result.searchParams.get('field')).toBe('bypassApprovalPin');
  });
});

describe('Goods in receipts (QA pack 03)', () => {
  const receipt = {
    id: 'gr-1',
    reference: 'GRN-9',
    status: 'DRAFT',
    supplier: { name: 'Karachi Distributors' },
    supplierInvoiceRef: 'INV-9',
    supplierInvoiceDate: new Date('2026-11-10T00:00:00.000Z'),
    receivedAt: new Date('2026-11-10T09:00:00.000Z'),
    purchaseOrder: null,
    distributorNtn: '1234567-8',
    distributorStrn: '17-00-1234-567-89',
    directPurchase: true,
    bypassReason: 'Urgent',
    bypassApprovedAt: new Date('2026-11-10T09:30:00.000Z'),
    bypassApprovedByUserId: 'user-2',
    exceptions: [],
    qualifiedPersonUserId: null,
    reversalRequiresWitness: false,
    reversalReason: null,
    lines: [
      {
        id: 'grl-1',
        batchNumber: 'AB-12',
        serialNumber: null,
        gtin: null,
        printedExpiry: new Date('2026-12-08T00:00:00.000Z'),
        expiryPrecision: 'DAY',
        printedMrpMinor: 12_000,
        receivedPacks: 2,
        bonusPacks: 0,
        canonicalUnitsPerPack: 10,
        receivedCanonicalUnits: 20,
        bonusCanonicalUnits: 0,
        acceptedCanonicalUnits: 20,
        rejectedCanonicalUnits: 0,
        rejectionReason: null,
        allocatedFreightMinor: 0,
        unitCostMinor: 1_000,
        medicine: { productName: 'Amoxicillin 500mg', controlled: false },
        packLevel: { level: 'STRIP' },
        stockLocation: { name: 'Main store' },
        quarantineLocation: null,
      },
    ],
  };

  it('shows one expiry for an exact-day line and names the approver in plain words', async () => {
    mocks.createCaller.mockReturnValue(
      callerStub({ goodsReceipts: vi.fn().mockResolvedValue([receipt]) })
    );
    render(await ReceivingPage({ searchParams: params({ branch: 'branch-1', receipt: 'gr-1' }) }));
    const line = screen.getByText(/Batch AB-12/);
    expect(line).toHaveTextContent(/expires 08-Dec-2026 ·/);
    expect(line.textContent).not.toMatch(/precision/);
    expect(document.body.textContent).toContain('Approved without an order');
    expect(document.body.textContent).toMatch(/Approved without an order .* by Bilal\./);
    expect(document.body.textContent).not.toMatch(/Bypass approved|predates verified approval/);
  });
});

describe('Goods in branch scope (QA pack 03)', () => {
  const two = {
    ...workspace,
    branches: [
      ...workspace.branches,
      {
        id: 'branch-2',
        code: 'EAST',
        name: 'East branch',
        city: 'Lahore',
        defaultStockLocationId: null,
      },
    ],
  };

  it('offers only the branch the user is assigned to', async () => {
    const goodsReceipts = vi.fn().mockResolvedValue([]);
    mocks.createCaller.mockReturnValue(
      callerStub({
        workspace: vi.fn().mockResolvedValue({ ...two, reachableBranchIds: ['branch-2'] }),
        goodsReceipts,
      })
    );
    render(await ReceivingPage({ searchParams: params({ branch: 'branch-1' }) }));
    expect(goodsReceipts).toHaveBeenCalledExactlyOnceWith({ branchId: 'branch-2' });
    expect(screen.queryByText('This surface could not load')).toBeNull();
  });

  it('says so when the user is assigned to no branch', async () => {
    const goodsReceipts = vi.fn();
    mocks.createCaller.mockReturnValue(
      callerStub({
        workspace: vi.fn().mockResolvedValue({ ...two, reachableBranchIds: [] }),
        goodsReceipts,
      })
    );
    render(await ReceivingPage({ searchParams: params() }));
    expect(
      screen.getByRole('heading', { name: 'Goods in needs a branch assignment' })
    ).toBeVisible();
    expect(goodsReceipts).not.toHaveBeenCalled();
  });

  it('carries the chosen branch on the tab links', async () => {
    render(await ReceivingPage({ searchParams: params({ branch: 'branch-1' }) }));
    const tabs = within(screen.getByRole('navigation', { name: 'Purchasing surfaces' }));
    expect(tabs.getByRole('link', { name: 'Suppliers' }).getAttribute('href')).toBe(
      '/pharmacy/purchasing/suppliers?branch=branch-1'
    );
  });

  it('keeps Returns for someone with financial access', async () => {
    render(await ReceivingPage({ searchParams: params({ branch: 'branch-1' }) }));
    const tabs = within(screen.getByRole('navigation', { name: 'Purchasing surfaces' }));
    expect(tabs.getByRole('link', { name: 'Returns & claims' })).toBeTruthy();
  });
});
