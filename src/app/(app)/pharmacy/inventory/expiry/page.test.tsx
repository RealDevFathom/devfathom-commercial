import { selectFieldControl } from '@/lib/testing/select-field';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { ExpiryBoardProps } from '@/components/pharmacy/inventory/expiry-board';

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  context: vi.fn(),
  lots: vi.fn(),
  board: vi.fn(),
  assigned: vi.fn(async () => new Set(['branch_a'])),
  can: vi.fn(async () => true),
  quarantineAllowed: vi.fn(async () => true),
  claim: vi.fn(),
  record: vi.fn(),
  redirect: vi.fn(),
  replace: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  redirect: mocks.redirect,
  useRouter: () => ({ replace: mocks.replace }),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.actor }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.context }));
vi.mock('@/lib/abac', () => ({
  can: mocks.can,
  subjectFromSession: (user: unknown) => user,
}));
vi.mock('@/lib/entitlements', () => ({ hasModule: () => true }));
vi.mock('@/server/routers/pharmacy-inventory', () => ({
  admittedInventoryBranchIds: mocks.assigned,
  expiryQuarantineAllowed: mocks.quarantineAllowed,
  EXPIRY_BOARD_WINDOWS: [30, 60, 90, 180],
  EXPIRY_QUARANTINE_ACTIONS: ['pharmacy:inventory', 'pharmacy:safety'],
  pharmacyInventoryRouter: {
    createCaller: () => ({
      expiryBoardLots: mocks.lots,
      draftExpiryReturnClaim: mocks.claim,
      recordUnrecordedBatch: mocks.record,
    }),
  },
}));
vi.mock('@/components/pharmacy/inventory/expiry-board', () => ({
  ExpiryBoard: (props: ExpiryBoardProps) => {
    mocks.board(props);
    return null;
  },
}));

import Page from './page';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('passes serialized return calendars and cumulative risk from the server page to the board', async () => {
  const context = {
    session: { user: { id: 'user_a' } },
    organization: { id: 'org_a' },
    entitlements: {},
    requestMeta: { ip: '203.0.113.7' },
    db: {
      pharmacyBranch: {
        findMany: vi.fn().mockResolvedValue([{ id: 'branch_a', name: 'Main', city: 'Karachi' }]),
      },
    },
  };
  mocks.actor.mockResolvedValue(context);
  mocks.context.mockResolvedValue(context);
  const expiresAt = new Date('2026-12-31T00:00:00.000Z');
  const opensAt = new Date('2026-12-01T00:00:00.000Z');
  const generatedAt = new Date('2026-11-15T00:00:00.000Z');
  const riskBuckets = [30, 60, 90].map((days) => ({ days, valueAtRiskMinor: days * 100 }));
  mocks.lots.mockResolvedValue({
    generatedAt,
    costVisible: true,
    riskBuckets,
    rows: [
      { expiresAt, returnWindowOpensAt: opensAt, returnDeadlineAt: expiresAt, markdown: null },
      { expiresAt, returnWindowOpensAt: null, returnDeadlineAt: null, markdown: null },
    ],
    unrecordedExpiryRows: [],
    suppliers: [{ id: 'supplier_a', name: 'Distributor' }],
  });

  render(await Page({ searchParams: Promise.resolve({ branch: 'branch_a', within: '30' }) }));

  expect(mocks.lots).toHaveBeenCalledExactlyOnceWith({ branchId: 'branch_a', withinDays: 30 });
  expect(mocks.board).toHaveBeenCalledWith(
    expect.objectContaining({
      branchId: 'branch_a',
      withinDays: 30,
      generatedAt: generatedAt.toISOString(),
      costVisible: true,
      riskBuckets,
      rows: [
        expect.objectContaining({
          expiresAt: expiresAt.toISOString(),
          returnWindowOpensAt: opensAt.toISOString(),
          returnDeadlineAt: expiresAt.toISOString(),
        }),
        expect.objectContaining({
          expiresAt: expiresAt.toISOString(),
          returnWindowOpensAt: null,
          returnDeadlineAt: null,
        }),
      ],
    })
  );
});

it('J23: refuses a member without inventory permission before any branch or lot read', async () => {
  const findMany = vi.fn().mockResolvedValue([{ id: 'branch_a', name: 'Main', city: 'Karachi' }]);
  const context = {
    session: { user: { id: 'cashier_a' } },
    organization: { id: 'org_a' },
    entitlements: {},
    requestMeta: { ip: '203.0.113.7' },
    db: { pharmacyBranch: { findMany } },
  };
  mocks.actor.mockResolvedValue(context);
  mocks.context.mockResolvedValue(context);
  mocks.can.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

  const view = render(await Page({ searchParams: Promise.resolve({ branch: 'branch_a' }) }));

  expect(view.getByText('You don’t have inventory access — ask an owner.')).toBeVisible();
  expect(mocks.can).toHaveBeenCalledWith(
    context.session.user,
    'pharmacy:inventory',
    undefined,
    expect.anything()
  );
  expect(findMany).not.toHaveBeenCalled();
  expect(mocks.assigned).not.toHaveBeenCalled();
  expect(mocks.lots).not.toHaveBeenCalled();
  expect(mocks.board).not.toHaveBeenCalled();
});

it('J23: lets a safety-only member read the board', async () => {
  const context = {
    session: { user: { id: 'safety_a' } },
    organization: { id: 'org_a' },
    entitlements: {},
    requestMeta: { ip: '203.0.113.7' },
    db: {
      pharmacyBranch: {
        findMany: vi.fn().mockResolvedValue([{ id: 'branch_a', name: 'Main', city: 'Karachi' }]),
      },
    },
  };
  mocks.actor.mockResolvedValue(context);
  mocks.context.mockResolvedValue(context);
  mocks.can.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  mocks.lots.mockResolvedValue({
    generatedAt: new Date('2026-11-15T00:00:00.000Z'),
    costVisible: false,
    riskBuckets: [],
    rows: [],
    unrecordedExpiryRows: [],
    suppliers: [],
  });

  const view = render(await Page({ searchParams: Promise.resolve({ branch: 'branch_a' }) }));

  expect(view.queryByText('You don’t have inventory access — ask an owner.')).toBeNull();
  expect(mocks.can).toHaveBeenNthCalledWith(
    2,
    context.session.user,
    'pharmacy:safety',
    undefined,
    expect.anything()
  );
  expect(mocks.assigned).toHaveBeenCalled();
});

it('DEV-660: explains a missing branch assignment instead of reading the board', async () => {
  const context = {
    session: { user: { id: 'user_a' } },
    organization: { id: 'org_a' },
    entitlements: {},
    requestMeta: { ip: '203.0.113.7' },
    db: {
      pharmacyBranch: {
        findMany: vi.fn().mockResolvedValue([{ id: 'branch_a', name: 'Main', city: 'Karachi' }]),
      },
    },
  };
  mocks.actor.mockResolvedValue(context);
  mocks.context.mockResolvedValue(context);
  mocks.assigned.mockResolvedValueOnce(new Set());

  const view = render(await Page({ searchParams: Promise.resolve({ branch: 'branch_a' }) }));

  expect(view.getByText('Branch assignment required')).toBeVisible();
  expect(mocks.lots).not.toHaveBeenCalled();
  expect(mocks.board).not.toHaveBeenCalled();
});

it('DEV-660: opens an assigned branch instead of an unassigned one named in the URL', async () => {
  const context = {
    session: { user: { id: 'user_a' } },
    organization: { id: 'org_a' },
    entitlements: {},
    requestMeta: { ip: '203.0.113.7' },
    db: {
      pharmacyBranch: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'branch_a', name: 'Main', city: 'Karachi' },
          { id: 'branch_b', name: 'Other', city: 'Lahore' },
        ]),
      },
    },
  };
  mocks.actor.mockResolvedValue(context);
  mocks.context.mockResolvedValue(context);
  mocks.lots.mockResolvedValue({
    generatedAt: new Date('2026-11-15T00:00:00.000Z'),
    riskBuckets: [],
    rows: [],
    unrecordedExpiryRows: [],
    suppliers: [],
  });

  const view = render(await Page({ searchParams: Promise.resolve({ branch: 'branch_b' }) }));

  expect(mocks.lots).toHaveBeenCalledExactlyOnceWith({ branchId: 'branch_a', withinDays: 90 });
  expect(view.queryByRole('option', { hidden: true, name: /Other/ })).toBeNull();
});

it('DEV-58: says so when a report drill-through names a branch the board cannot show', async () => {
  const context = {
    session: { user: { id: 'user_a' } },
    organization: { id: 'org_a' },
    entitlements: {},
    requestMeta: { ip: '203.0.113.7' },
    db: {
      pharmacyBranch: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'branch_a', name: 'Main', city: 'Karachi' },
          { id: 'branch_b', name: 'Other', city: 'Lahore' },
        ]),
      },
    },
  };
  mocks.actor.mockResolvedValue(context);
  mocks.context.mockResolvedValue(context);
  mocks.lots.mockResolvedValue({
    generatedAt: new Date('2026-11-15T00:00:00.000Z'),
    riskBuckets: [],
    rows: [],
    unrecordedExpiryRows: [],
    suppliers: [],
  });
  const notice = /requested branch is not one of your inventory branches/;

  const substituted = render(
    await Page({ searchParams: Promise.resolve({ branch: 'branch_b', within: '180' }) })
  );
  expect(substituted.getByRole('status')).toHaveTextContent(notice);
  expect(substituted.getByRole('status')).toHaveTextContent('shows Main instead');
  cleanup();

  const requested = render(
    await Page({ searchParams: Promise.resolve({ branch: 'branch_a', within: '180' }) })
  );
  expect(requested.queryByText(notice)).toBeNull();
  cleanup();

  const unspecified = render(await Page({ searchParams: Promise.resolve({ within: '180' }) }));
  expect(unspecified.queryByText(notice)).toBeNull();
});

it('DEV-728: drafts one distributor return claim through the server procedure', async () => {
  const context = {
    session: { user: { id: 'user_a' } },
    organization: { id: 'org_a' },
    entitlements: {},
    requestMeta: { ip: '203.0.113.7' },
    db: {
      pharmacyBranch: {
        findMany: vi.fn().mockResolvedValue([{ id: 'branch_a', name: 'Main', city: 'Karachi' }]),
      },
    },
  };
  mocks.actor.mockResolvedValue(context);
  mocks.context.mockResolvedValue(context);
  mocks.lots.mockResolvedValue({
    generatedAt: new Date('2026-11-15T00:00:00.000Z'),
    costVisible: true,
    riskBuckets: [],
    rows: [],
    unrecordedExpiryRows: [],
    suppliers: [],
  });
  mocks.claim.mockResolvedValue({
    created: true,
    purchaseReturn: { id: 'ret_1', reference: 'EXPC-1', status: 'DRAFT' },
    lineCount: 2,
    skipped: 1,
  });
  render(await Page({ searchParams: Promise.resolve({ branch: 'branch_a', within: '60' }) }));
  const { action } = mocks.board.mock.calls[0]![0] as ExpiryBoardProps;

  const data = new FormData();
  data.set('action', 'claim');
  data.set('branchId', 'branch_a');
  data.set('within', '60');
  data.set('supplierId', 'supplier_a');
  data.set('reason', 'Near-expiry return claim');
  data.append('position', 'lot_1|location_1');
  data.append('position', 'lot_2|location_2');
  await action(data);

  expect(mocks.claim).toHaveBeenCalledExactlyOnceWith({
    branchId: 'branch_a',
    supplierId: 'supplier_a',
    positions: [
      { inventoryLotId: 'lot_1', stockLocationId: 'location_1' },
      { inventoryLotId: 'lot_2', stockLocationId: 'location_2' },
    ],
    reason: 'Near-expiry return claim',
  });
  const destination = new URL(String(mocks.redirect.mock.calls[0]![0]), 'https://app.invalid');
  expect(destination.searchParams.get('kind')).toBe('success');
  expect(destination.searchParams.get('within')).toBe('60');
  expect(destination.searchParams.get('notice')).toContain('Expiry claim draft EXPC-1');
  expect(destination.searchParams.get('notice')).toContain('2 lots (1 skipped');
});

it('DEV-627: tells the board when the read withheld purchase cost', async () => {
  const context = {
    session: { user: { id: 'user_a' } },
    organization: { id: 'org_a' },
    entitlements: {},
    requestMeta: { ip: '203.0.113.7' },
    db: {
      pharmacyBranch: {
        findMany: vi.fn().mockResolvedValue([{ id: 'branch_a', name: 'Main', city: 'Karachi' }]),
      },
    },
  };
  mocks.actor.mockResolvedValue(context);
  mocks.context.mockResolvedValue(context);
  const expiresAt = new Date('2026-12-31T00:00:00.000Z');
  mocks.lots.mockResolvedValue({
    generatedAt: new Date('2026-11-15T00:00:00.000Z'),
    costVisible: false,
    riskBuckets: [],
    rows: [
      {
        expiresAt,
        returnWindowOpensAt: null,
        returnDeadlineAt: null,
        markdown: null,
        valueAtRiskMinor: null,
      },
    ],
    unrecordedExpiryRows: [],
    suppliers: [],
  });

  render(await Page({ searchParams: Promise.resolve({ branch: 'branch_a' }) }));

  const props = mocks.board.mock.calls[0]![0] as ExpiryBoardProps;
  expect(props.costVisible).toBe(false);
  expect(props.riskBuckets).toEqual([]);
  expect(props.rows[0]?.valueAtRiskMinor).toBeNull();
  expect(props.rows[0]).not.toHaveProperty('unitCostMinor');
});

it('DEV-61 applies expiry filters immediately with replacement history and one-click return', async () => {
  const context = {
    session: { user: { id: 'user_a' } },
    organization: { id: 'org_a' },
    entitlements: {},
    requestMeta: { ip: '203.0.113.7' },
    db: {
      pharmacyBranch: {
        findMany: vi.fn().mockResolvedValue([{ id: 'branch_a', name: 'Main', city: 'Karachi' }]),
      },
    },
  };
  mocks.actor.mockResolvedValue(context);
  mocks.context.mockResolvedValue(context);
  mocks.lots.mockResolvedValue({
    generatedAt: new Date('2026-11-16T00:00:00Z'),
    costVisible: false,
    riskBuckets: [],
    rows: [],
    unrecordedExpiryRows: [],
    suppliers: [],
  });
  render(
    await Page({
      searchParams: Promise.resolve({ branch: 'branch_a', within: '30', view: 'print' }),
    })
  );
  fireEvent.change(selectFieldControl(screen.getByRole('combobox', { name: 'Expiring within' })), {
    target: { value: '90' },
  });
  expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(
    '/pharmacy/inventory/expiry?view=print&branch=branch_a&within=90',
    { scroll: false }
  );
  expect(screen.queryByRole('button', { name: 'Show' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Back to inventory' })).toHaveAttribute(
    'href',
    '/pharmacy/inventory?branch=branch_a'
  );
});

it('DEV-853: lists unrecorded-expiry lots and records the real batch and expiry', async () => {
  const context = {
    session: { user: { id: 'user_a' } },
    organization: { id: 'org_a' },
    entitlements: {},
    requestMeta: { ip: '203.0.113.7' },
    db: {
      pharmacyBranch: {
        findMany: vi.fn().mockResolvedValue([{ id: 'branch_a', name: 'Main', city: 'Karachi' }]),
      },
    },
  };
  mocks.actor.mockResolvedValue(context);
  mocks.context.mockResolvedValue(context);
  mocks.lots.mockResolvedValue({
    generatedAt: new Date('2026-11-18T00:00:00Z'),
    costVisible: false,
    riskBuckets: [],
    rows: [],
    unrecordedExpiryRows: [
      {
        key: 'lot_9:location_1',
        inventoryLotId: 'lot_9',
        stockLocationId: 'location_1',
        locationName: 'Main shelf',
        medicineName: 'Legacy Panadol',
        batchNumber: null,
        printedExpiry: null,
        onHandUnits: 40,
        unitsPerPack: 10,
        printedMrpMinor: 2500,
      },
    ],
    suppliers: [],
  });
  mocks.record.mockResolvedValue({
    inventoryLotId: 'lot_9',
    batchNumber: 'B-REAL',
    expiresAt: new Date('2027-06-30T19:00:00.000Z'),
    expiryPrecision: 'MONTH',
  });
  render(await Page({ searchParams: Promise.resolve({ branch: 'branch_a', within: '90' }) }));
  expect(screen.getByRole('heading', { name: 'Batch or expiry not recorded' })).toBeVisible();
  expect(screen.getByText(/Batch not recorded · Expiry not recorded/)).toBeVisible();

  const { action } = mocks.board.mock.calls[0]![0] as ExpiryBoardProps;
  const data = new FormData();
  data.set('action', 'record');
  data.set('branchId', 'branch_a');
  data.set('within', '90');
  data.set('inventoryLotId', 'lot_9');
  data.set('batchNumber', 'B-REAL');
  // A day-printed pack keeps its day (never widened to the month's end).
  data.set('expiry', '2027-06-10');
  await action(data);

  expect(mocks.record).toHaveBeenCalledExactlyOnceWith({
    branchId: 'branch_a',
    inventoryLotId: 'lot_9',
    batchNumber: 'B-REAL',
    printedExpiry: new Date('2027-06-10T00:00:00.000Z'),
    expiryPrecision: 'DAY',
  });
  const destination = new URL(String(mocks.redirect.mock.calls[0]![0]), 'https://app.invalid');
  expect(destination.searchParams.get('kind')).toBe('success');
  expect(destination.searchParams.get('notice')).toContain('Recorded for batch B-REAL');
});

it.each([true, false])(
  'P09: offers the quarantine action exactly when the server gate admits the viewer (%s)',
  async (allowed) => {
    const context = {
      session: { user: { id: 'user_a' } },
      organization: { id: 'org_a' },
      entitlements: {},
      requestMeta: { ip: '203.0.113.7' },
      db: {
        pharmacyBranch: {
          findMany: vi.fn().mockResolvedValue([{ id: 'branch_a', name: 'Main', city: 'Karachi' }]),
        },
      },
    };
    mocks.actor.mockResolvedValue(context);
    mocks.context.mockResolvedValue(context);
    mocks.quarantineAllowed.mockResolvedValueOnce(allowed);
    mocks.lots.mockResolvedValue({
      generatedAt: new Date('2026-11-15T00:00:00.000Z'),
      costVisible: false,
      riskBuckets: [],
      rows: [],
      unrecordedExpiryRows: [],
      suppliers: [],
    });

    render(await Page({ searchParams: Promise.resolve({ branch: 'branch_a' }) }));

    expect(mocks.quarantineAllowed).toHaveBeenCalledWith(context);
    expect(mocks.board).toHaveBeenCalledWith(expect.objectContaining({ canQuarantine: allowed }));
  }
);
