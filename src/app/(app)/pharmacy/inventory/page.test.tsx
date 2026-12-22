import { selectFieldControl } from '@/lib/testing/select-field';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  context: vi.fn(),
  caller: vi.fn(),
  stockValuation: vi.fn(),
  businessTotal: vi.fn(),
  valuationAccess: vi.fn(),
  module: vi.fn(),
  form: vi.fn(),
  writeOff: vi.fn(),
  release: vi.fn(),
  releaseSafety: vi.fn(),
  quarantineExpiring: vi.fn(),
  holds: vi.fn(),
  createLocation: vi.fn(),
  acknowledgeRecall: vi.fn(),
  closeRecall: vi.fn(),
  reach: vi.fn(),
  untracked: vi.fn(),
  noticeBranches: vi.fn(),
  noticeBranchesFor: vi.fn(),
  toAcknowledge: vi.fn(),
  can: vi.fn(),
  redirect: vi.fn(),
  assigned: vi.fn(),
  cycleList: vi.fn(),
  createCount: vi.fn(),
  approveCount: vi.fn(),
  witnessOptions: vi.fn(),
  lotPage: vi.fn(),
  totals: vi.fn(),
  drafts: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  redirect: mocks.redirect,
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => '/pharmacy/inventory',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.actor }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.context }));
vi.mock('@/lib/entitlements', () => ({ hasModule: mocks.module }));
vi.mock('@/lib/abac', () => ({ can: mocks.can, subjectFromSession: (user: unknown) => user }));
vi.mock('@/server/routers/pharmacy-inventory', () => ({
  admittedInventoryBranchIds: mocks.assigned,
  canViewInventoryBusinessTotal: mocks.businessTotal,
  prepareInventoryValuationAccess: mocks.valuationAccess,
  pharmacyInventoryRouter: { createCaller: mocks.caller },
}));
// RC3: what the person may do comes from the same reach the server checks; each test says who.
vi.mock('@/lib/pharmacy/recall-branch-reach', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pharmacy/recall-branch-reach')>()),
  recallActorReach: mocks.reach,
  recallNoticeBranchIdsFor: mocks.noticeBranchesFor,
}));
vi.mock('@/lib/pharmacy/untracked-stock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/pharmacy/untracked-stock')>();
  mocks.untracked.mockImplementation(actual.untrackedStockForMedicines);
  mocks.toAcknowledge.mockImplementation(actual.recallBranchesToAcknowledgeFor);
  return {
    ...actual,
    untrackedStockForMedicines: mocks.untracked,
    recallBranchesToAcknowledgeFor: mocks.toAcknowledge,
  };
});
vi.mock('./break-pack-form', () => ({
  BreakPackForm: (props: unknown) => {
    mocks.form(props);
    return null;
  },
}));
// DEV-628: the real witness query runs against ctx.db unless a test overrides it.
vi.mock('@/lib/pharmacy/write-off-witness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/pharmacy/write-off-witness')>();
  mocks.witnessOptions.mockImplementation(actual.writeOffWitnessOptions);
  return { ...actual, writeOffWitnessOptions: mocks.witnessOptions };
});
// DEV-1052: hold ownership is read from the database; each test says who holds what.
vi.mock('@/lib/pharmacy/quarantine-holds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pharmacy/quarantine-holds')>()),
  listQuarantineHolds: mocks.holds,
}));
// The screen reads one page of each list and aggregate totals; these mocks answer from the same
// per-test `lots` array, applying the status rules the database applies.
vi.mock('@/lib/pharmacy/inventory-lot-page', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pharmacy/inventory-lot-page')>()),
  readInventoryStockTotals: mocks.totals,
  readDraftLotsByMedicine: mocks.drafts,
}));
// Async server-component verification belongs to the migrated DB/browser lane.
vi.mock('@/components/camera/cold-chain-camera-section', () => ({
  ColdChainCameraSection: () => null,
}));

import PharmacyInventoryPage from './page';

const branch = { id: 'branch-main', name: 'Main', city: 'Karachi' };
const location = {
  id: 'rack',
  branchId: branch.id,
  name: 'Rack',
  code: 'RACK-1',
  kind: 'RACK_BIN',
  active: true,
  coldChain: false,
};
const available = {
  stockLocationId: location.id,
  disposition: 'AVAILABLE',
  onHandUnits: 34,
  sealedPacks: 3,
  looseUnits: 4,
  location,
};
const lot = {
  id: 'lot-a',
  supplierName: 'Supplier',
  unitsPerPack: 10,
  receivedAt: new Date('2026-01-01'),
  batch: {
    id: 'batch-a',
    medicineId: 'medicine',
    batchNumber: 'B-100',
    state: 'ACTIVE',
    expiresAt: new Date('2099-01-01'),
    medicine: { productName: 'Medicine A', brandName: null, strengths: [] },
  },
  balances: [available],
};
const lots = vi.fn();
type TestLot = typeof lot;
type StockStatus = 'sellable' | 'expired' | 'held' | 'all' | 'available' | 'stocked';
const passed = (row: TestLot) => row.batch.expiresAt != null && row.batch.expiresAt <= new Date();
const stocked = (row: TestLot, dispositions: string[]) =>
  row.balances.some((b) => dispositions.includes(b.disposition) && b.onHandUnits > 0);
const inStatus = (row: TestLot, status: StockStatus) =>
  status === 'all'
    ? true
    : status === 'available'
      ? stocked(row, ['AVAILABLE'])
      : status === 'stocked'
        ? stocked(row, ['AVAILABLE', 'QUARANTINE', 'DAMAGED'])
        : status === 'sellable'
          ? stocked(row, ['AVAILABLE']) && !passed(row)
          : status === 'expired'
            ? stocked(row, ['AVAILABLE']) && passed(row)
            : stocked(row, ['QUARANTINE', 'DAMAGED']);
const inventoryTransaction = vi.fn(
  (read: (tx: { pharmacyInventoryLot: { findMany: typeof lots } }) => unknown) =>
    read({ pharmacyInventoryLot: { findMany: lots } })
);
const nearExpiry = vi.fn();
let ctx: ReturnType<typeof makeContext>;

function makeContext() {
  return {
    session: { user: { id: 'user', status: 'ACTIVE' } },
    organization: { id: 'org', isDemo: false },
    entitlements: {},
    requestMeta: { ip: '203.0.113.7' },
    audit: { detail: {} },
    db: {
      organization: {
        findFirst: vi.fn().mockResolvedValue({
          requireApprovalAuthenticator: false,
          pharmacyBranchTransfersEnabled: true,
        }),
      },
      pharmacyBranch: { findMany: vi.fn().mockResolvedValue([branch]) },
      pharmacyStockLocation: { findMany: vi.fn().mockResolvedValue([location]) },
      pharmacyInventoryLot: { findMany: lots },
      $transaction: inventoryTransaction,
      pharmacyInventoryCount: { findMany: vi.fn().mockResolvedValue([]) },
      pharmacyInterbranchTransfer: { findMany: vi.fn().mockResolvedValue([]) },
      pharmacyRecallNotice: { findMany: vi.fn().mockResolvedValue([]) },
      pharmacyManufacturingBatch: { findMany: vi.fn().mockResolvedValue([]) },
      pharmacyStockSignal: { findMany: vi.fn().mockResolvedValue([]) },
      // A colleague without a PIN is still assigned, so nobody is solo by default.
      user: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(1) },
      pharmacyTemperatureLog: { findMany: vi.fn().mockResolvedValue([]) },
    },
  };
}

async function show(notice: { notice?: string; kind?: string; missingCost?: string } = {}) {
  const page = await PharmacyInventoryPage({
    searchParams: Promise.resolve({ branch: branch.id, ...notice }),
  });
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(page);
  });
  return view;
}

beforeEach(() => {
  vi.clearAllMocks();
  ctx = makeContext();
  mocks.actor.mockResolvedValue(ctx);
  mocks.context.mockResolvedValue(ctx);
  mocks.module.mockReturnValue(true);
  mocks.assigned.mockResolvedValue(new Set([branch.id]));
  mocks.businessTotal.mockResolvedValue(false);
  mocks.valuationAccess.mockResolvedValue({ canSeeMoney: false, canOpenFinanceReport: false });
  mocks.caller.mockReturnValue({
    nearExpiryBoard: nearExpiry,
    inventoryLotPage: mocks.lotPage,
    stockValuation: mocks.stockValuation,
    temperatureZoneStatuses: vi.fn().mockResolvedValue([]),
    writeOff: mocks.writeOff,
    releaseQuarantinedPart: mocks.release,
    releaseSafetyQuarantine: mocks.releaseSafety,
    quarantineExpiring: mocks.quarantineExpiring,
    createLocation: mocks.createLocation,
    acknowledgeRecall: mocks.acknowledgeRecall,
    closeRecall: mocks.closeRecall,
    dailyCycleCountList: mocks.cycleList,
    createCount: mocks.createCount,
    approveCount: mocks.approveCount,
  });
  mocks.reach.mockResolvedValue({ all: true, branchIds: new Set([branch.id]) });
  mocks.noticeBranches.mockResolvedValue(new Set([branch.id]));
  mocks.noticeBranchesFor.mockImplementation(
    async (_db: unknown, _org: string, notices: { id: string }[]) =>
      new Map(
        await Promise.all(notices.map(async (n) => [n.id, await mocks.noticeBranches(n)] as const))
      )
  );
  mocks.toAcknowledge.mockImplementation(
    async (_db: unknown, _org: string, notices: { id: string }[]) =>
      new Map(notices.map((n) => [n.id, new Set([branch.id])]))
  );
  mocks.cycleList.mockResolvedValue([]);
  mocks.createCount.mockResolvedValue({});
  mocks.approveCount.mockResolvedValue({});
  mocks.can.mockResolvedValue(true);
  mocks.createLocation.mockResolvedValue({});
  mocks.writeOff.mockResolvedValue({});
  mocks.release.mockResolvedValue({});
  mocks.releaseSafety.mockResolvedValue({});
  // No recorded owner: the screen treats every held unit as a safety hold.
  mocks.holds.mockResolvedValue(new Map());
  nearExpiry.mockResolvedValue([]);
  mocks.stockValuation.mockResolvedValue({
    productCount: 1,
    businessTotal: false,
    canSeeBusinessTotal: false,
    money: null,
  });
  lots.mockResolvedValue([lot]);
  mocks.lotPage.mockImplementation(
    async (input: { status: StockStatus; page?: number; pageSize?: number }) => {
      const matching = ((await lots()) as TestLot[]).filter((row) => inStatus(row, input.status));
      const pageSize = input.pageSize ?? 50;
      const pageCount = Math.max(1, Math.ceil(matching.length / pageSize));
      const page = Math.min(input.page ?? 1, pageCount);
      return {
        rows: matching.slice((page - 1) * pageSize, page * pageSize),
        total: matching.length,
        hasMore: page < pageCount,
        page,
        pageCount,
        pageSize,
      };
    }
  );
  mocks.totals.mockImplementation(async () => {
    const rows = (await lots()) as TestLot[];
    const sum = (keep: (row: TestLot, b: TestLot['balances'][number]) => boolean) =>
      rows.reduce(
        (total, row) =>
          total + row.balances.filter((b) => keep(row, b)).reduce((n, b) => n + b.onHandUnits, 0),
        0
      );
    const active = (row: TestLot) => row.batch.state === 'ACTIVE';
    return {
      sellableUnits: sum(
        (row, b) =>
          b.disposition === 'AVAILABLE' && b.onHandUnits > 0 && active(row) && !passed(row)
      ),
      expiredUnits: sum(
        (row, b) => b.disposition === 'AVAILABLE' && b.onHandUnits > 0 && active(row) && passed(row)
      ),
      heldUnits: sum(
        (row, b) => b.disposition !== 'AVAILABLE' || (b.onHandUnits > 0 && !active(row))
      ),
      recalledUnits: sum((row, b) => row.batch.state === 'RECALLED' && b.onHandUnits > 0),
    };
  });
  mocks.drafts.mockImplementation(async () => {
    const rows = (await lots()) as TestLot[];
    return new Map(
      rows
        .filter((row) =>
          row.balances.some((b) => b.disposition === 'AVAILABLE' && b.onHandUnits > 0)
        )
        .map((row) => [row.batch.medicineId, row] as const)
    );
  });
});

describe('inventory table keyboard scrolling', () => {
  it('focuses the named viewport that directly scrolls the table', async () => {
    await show();
    const region = screen.getByRole('region', { name: 'Pharmacy inventory batches' });
    const table = within(region).getByRole('table');
    expect(table.parentElement).toBe(region);
    expect(region).toHaveAttribute('tabindex', '0');
    expect(region).toHaveClass(
      'overflow-x-auto',
      'focus-visible:outline-2',
      'focus-visible:outline-ring'
    );
    region.focus();
    expect(region).toHaveFocus();
  });
});

describe('DEV-862 salt and strength under the product name', () => {
  it('shows the salt and strength under the name when recorded', async () => {
    lots.mockResolvedValue([
      {
        ...lot,
        batch: {
          ...lot.batch,
          medicine: {
            productName: 'Medicine A',
            brandName: null,
            strengths: [{ value: '500.000000', unit: 'mg', ingredient: { name: 'paracetamol' } }],
          },
        },
      },
    ]);
    await show();
    expect(screen.getByText('paracetamol 500 mg')).toBeInTheDocument();
  });

  const withParacetamol = () => ({
    ...lot,
    batch: {
      ...lot.batch,
      medicine: {
        productName: 'Medicine A',
        brandName: null,
        strengths: [{ value: '500.000000', unit: 'mg', ingredient: { name: 'paracetamol' } }],
      },
    },
  });

  it('names the salt and strength in the lot pickers of other stock forms', async () => {
    lots.mockResolvedValue([withParacetamol()]);
    await show();
    expect(
      screen.getAllByRole('option', { hidden: true, name: /Medicine A \(paracetamol 500 mg\) · /i })
        .length
    ).toBeGreaterThan(0);
  });

  it('shows the salt and strength on the daily cycle count row', async () => {
    lots.mockResolvedValue([withParacetamol()]);
    mocks.cycleList.mockResolvedValue([
      {
        inventoryLotId: 'lot-a',
        stockLocationId: location.id,
        medicineName: 'Medicine A',
        batchNumber: 'B-100',
        unitsPerPack: 10,
        locationName: 'Rack',
        soldUnits: 40,
        stockValueMinor: 100_000,
        basis: ['FAST_MOVER'],
      },
    ]);
    await show();
    const card = within(
      screen
        .getByRole('heading', { name: 'Daily stock count' })
        .closest('[data-slot="section-card"]')! as HTMLElement
    );
    expect(card.getByText('paracetamol 500 mg')).toBeInTheDocument();
  });

  it('shows the salt and strength on a stock signal', async () => {
    ctx.db.pharmacyStockSignal.findMany.mockResolvedValue([
      {
        id: 'sig-1',
        kind: 'LOW_STOCK',
        dueAt: new Date('2099-01-01'),
        dataWindowStart: new Date('2098-12-01'),
        dataWindowEnd: new Date('2098-12-31'),
        sourceObservedAt: new Date('2098-12-31'),
        confidence: 'HIGH',
        explanation: 'Running low',
        status: 'OPEN',
        medicineId: 'medicine',
        neededUnits: 10,
        medicine: {
          productName: 'Medicine A',
          strengths: [{ value: '500', unit: 'mg', ingredient: { name: 'paracetamol' } }],
        },
        location: null,
      },
    ]);
    await show();
    expect(screen.getByText('paracetamol 500 mg')).toBeInTheDocument();
  });

  it('shows nothing extra when no strength is recorded', async () => {
    await show();
    expect(screen.queryByText(/paracetamol/)).not.toBeInTheDocument();
    expect(screen.getByText(/Batch B-100/)).toBeInTheDocument();
  });
});

/** A frozen count line as the page reads it, with the medicine, batch and shelf it names. */
function countLine(over: Record<string, unknown> = {}) {
  return {
    id: 'line-1',
    stockLocationId: location.id,
    expectedUnits: 34,
    countedUnits: 32,
    varianceUnits: -2,
    lot: {
      batch: { batchNumber: 'B-100', medicine: { productName: 'Medicine A', brandName: null } },
    },
    ...over,
  };
}

describe('physical count prerequisites', () => {
  function countCard() {
    return within(
      screen
        .getByRole('heading', { name: 'Stock count' })
        .closest('[data-slot="section-card"]')! as HTMLElement
    );
  }

  it.each([
    ['no received lots', []],
    ['depleted stock', [{ ...lot, balances: [{ ...available, onHandUnits: 0 }] }]],
    [
      'quarantined stock only',
      [{ ...lot, balances: [{ ...available, disposition: 'QUARANTINE' }] }],
    ],
  ])('explains unavailable stock with an existing location: %s', async (_state, rows) => {
    lots.mockResolvedValue(rows);
    await show();
    const card = countCard();
    expect(
      card.getByText(
        'No available received stock to count at this branch. Receive stock before starting a count.'
      )
    ).toBeVisible();
    expect(card.getByRole('link', { name: 'Receive stock' })).toHaveAttribute(
      'href',
      `/pharmacy/purchasing/receiving?branch=${branch.id}`
    );
    expect(card.queryByText(/create a location/i)).not.toBeInTheDocument();
    expect(card.queryByRole('button', { name: 'Save stock count' })).not.toBeInTheDocument();
    expect(card.queryByText('0', { exact: true })).not.toBeInTheDocument();
  });

  it('lets the count form shrink to one column so a long lot name cannot scroll the page sideways', async () => {
    await show();
    const form = screen.getByRole('button', { name: 'Save stock count' }).closest('form')!;
    expect(form).toHaveClass('grid-cols-1', 'sm:grid-cols-2', 'min-w-0');
  });

  it('explains a missing location only when the branch has none', async () => {
    ctx.db.pharmacyStockLocation.findMany.mockResolvedValue([]);
    lots.mockResolvedValue([]);
    await show();
    const card = countCard();
    expect(
      card.getByText(
        'No active stock location exists for this branch. Create a location in Locations, then receive stock before starting a count.'
      )
    ).toBeVisible();
    expect(card.getByRole('link', { name: 'Receive stock' })).toHaveAttribute(
      'href',
      `/pharmacy/purchasing/receiving?branch=${branch.id}`
    );
    expect(card.queryByRole('button', { name: 'Save stock count' })).not.toBeInTheDocument();
  });

  it('offers the count form when available stock and a location exist', async () => {
    await show();
    const card = countCard();
    expect(card.getByRole('button', { name: 'Save stock count' })).toBeVisible();
    expect(
      card.getByRole('option', { hidden: true, name: 'Medicine A · batch B-100 · Rack' })
    ).toHaveValue(`${lot.id}:${location.id}`);
    expect(card.queryByRole('link', { name: 'Receive stock' })).not.toBeInTheDocument();
  });
});

describe('DEV-682 daily cycle count', () => {
  const item = (lotId: string, name: string, basis: string[]) => ({
    inventoryLotId: lotId,
    stockLocationId: location.id,
    medicineName: name,
    batchNumber: `B-${lotId}`,
    locationName: 'Rack',
    unitsPerPack: 10,
    soldUnits: 40,
    stockValueMinor: 100_000,
    basis,
  });
  function cycleCard() {
    return within(
      screen
        .getByRole('heading', { name: 'Daily stock count' })
        .closest('[data-slot="section-card"]')! as HTMLElement
    );
  }

  it('lists the SQL-ranked positions and submits every counted line as one draft count', async () => {
    mocks.cycleList.mockResolvedValue([
      item('lot-a', 'Medicine A', ['FAST_MOVER']),
      item('lot-b', 'Medicine B', ['HIGH_VALUE']),
    ]);
    await show();
    expect(mocks.cycleList).toHaveBeenCalledWith({ branchId: branch.id });
    const card = cycleCard();
    expect(card.getByText('Sells often')).toBeVisible();
    expect(card.getByText('High value')).toBeVisible();
    const sealed = card.getAllByRole('spinbutton', { name: /Counted sealed packs/ });
    const loose = card.getAllByRole('spinbutton', { name: /Counted loose units/ });
    fireEvent.change(sealed[0]!, { target: { value: '3' } });
    fireEvent.change(loose[0]!, { target: { value: '4' } });
    fireEvent.change(sealed[1]!, { target: { value: '0' } });
    fireEvent.change(loose[1]!, { target: { value: '7' } });
    fireEvent.submit(card.getByRole('button', { name: 'Submit counted stock' }).closest('form')!);
    await waitFor(() =>
      expect(mocks.createCount).toHaveBeenCalledExactlyOnceWith({
        branchId: branch.id,
        varianceThreshold: 0,
        readings: [
          {
            inventoryLotId: 'lot-a',
            stockLocationId: location.id,
            countedSealedPacks: 3,
            countedLooseUnits: 4,
          },
          {
            inventoryLotId: 'lot-b',
            stockLocationId: location.id,
            countedSealedPacks: 0,
            countedLooseUnits: 7,
          },
        ],
      })
    );
    expect(mocks.approveCount).not.toHaveBeenCalled();
  });

  it('is not offered to a role that cannot control inventory', async () => {
    mocks.can.mockResolvedValue(false);
    await show();
    expect(screen.queryByRole('heading', { name: 'Daily stock count' })).not.toBeInTheDocument();
    expect(mocks.cycleList).not.toHaveBeenCalled();
  });

  it('asks for a variance reason before approving a count with a variance', async () => {
    ctx.db.pharmacyInventoryCount.findMany.mockResolvedValue([
      {
        id: 'count-1',
        status: 'OPEN',
        createdAt: new Date('2026-11-15'),
        varianceReason: null,
        lines: [countLine()],
      },
    ]);
    await show();
    const reason = screen.getByLabelText('Reason for the difference');
    expect(reason).toBeRequired();
    fireEvent.change(reason, { target: { value: 'Two strips broken, not logged' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Approve count' }).closest('form')!);
    await waitFor(() =>
      expect(mocks.approveCount).toHaveBeenCalledExactlyOnceWith({
        branchId: branch.id,
        countId: 'count-1',
        idempotencyKeyPrefix: 'ui-count:count-1',
        varianceReason: 'Two strips broken, not logged',
        soloPin: undefined,
      })
    );
  });

  it('offers the solo-owner PIN only on a count the viewer raised that awaits a co-author', async () => {
    ctx.db.pharmacyInventoryCount.findMany.mockResolvedValue([
      {
        id: 'count-own',
        status: 'AWAITING_COAUTH',
        createdById: 'user',
        createdAt: new Date('2026-11-15'),
        varianceReason: null,
        lines: [countLine({ varianceUnits: -9 })],
      },
      {
        id: 'count-other',
        status: 'AWAITING_COAUTH',
        createdById: 'someone-else',
        createdAt: new Date('2026-11-15'),
        varianceReason: null,
        lines: [countLine({ varianceUnits: -9 })],
      },
    ]);
    await show();
    expect(screen.getAllByLabelText('Your PIN, if you work alone')).toHaveLength(1);
    const form = screen.getByLabelText('Your PIN, if you work alone').closest('form')!;
    fireEvent.change(within(form).getByLabelText('Reason for the difference'), {
      target: { value: 'Breakage' },
    });
    fireEvent.change(within(form).getByLabelText('Your PIN, if you work alone'), {
      target: { value: '2468' },
    });
    fireEvent.submit(form);
    await waitFor(() =>
      expect(mocks.approveCount).toHaveBeenCalledExactlyOnceWith({
        branchId: branch.id,
        countId: 'count-own',
        idempotencyKeyPrefix: 'ui-count:count-own',
        varianceReason: 'Breakage',
        soloPin: '2468',
      })
    );
  });

  it('shows the recorded reason on an approved count', async () => {
    ctx.db.pharmacyInventoryCount.findMany.mockResolvedValue([
      {
        id: 'count-2',
        status: 'APPROVED',
        createdAt: new Date('2026-11-15'),
        varianceReason: 'Expired strip removed',
        lines: [countLine({ varianceUnits: -1 })],
      },
    ]);
    await show();
    expect(screen.getByText('Reason: Expired strip removed')).toBeVisible();
    expect(screen.queryByLabelText('Reason for the difference')).not.toBeInTheDocument();
  });
});

describe('inventory success notice', () => {
  const css = readFileSync(join(__dirname, '../../../globals.css'), 'utf8');
  function themeVariables(theme: 'light' | 'dark') {
    const values = new Map<string, string>();
    for (const block of css.matchAll(/(?:^|\n)(:root|\[data-theme='dark'\])\s*\{([^}]+)\}/g)) {
      if (block[1] !== ':root' && theme !== 'dark') continue;
      for (const declaration of block[2]!.matchAll(/(--[\w-]+):\s*([^;]+);/g))
        values.set(declaration[1]!, declaration[2]!.trim());
    }
    return values;
  }
  function color(token: string, values: Map<string, string>): number[] {
    const value = values.get(token);
    if (!value) throw new Error(`Undefined notice color token ${token}`);
    const reference = /^var\((--[\w-]+)\)$/.exec(value);
    if (reference) return color(reference[1]!, values);
    const hex = /^#([\da-f]{6})$/i.exec(value)?.[1];
    if (!hex) throw new Error(`Unsupported notice color ${token}`);
    return [0, 2, 4].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
  }
  function luminance(rgb: number[]) {
    const linear = rgb.map((channel) => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722;
  }
  it.each(['light', 'dark'] as const)(
    'meets 4.5:1 text contrast on real %s theme surfaces',
    async (theme) => {
      await show({ notice: 'Inventory action completed.', kind: 'success' });
      const notice = screen.getByText('Inventory action completed.');
      expect(notice).toHaveAttribute('role', 'status');
      const classes = notice.className.split(/\s+/);
      const foreground = classes.find((value) => /^text-success(?:-foreground)?$/.test(value));
      const background = classes.find((value) =>
        /^bg-success(?:-background)?(?:\/\d+)?$/.test(value)
      );
      if (!foreground || !background) throw new Error('Notice has no semantic success colors');
      const variables = themeVariables(theme);
      const text = color(foreground.replace('text-', '--'), variables);
      const [backgroundClass, opacity = '100'] = background.split('/');
      const tint = color(backgroundClass!.replace('bg-', '--'), variables);
      for (const surface of ['--surface-page', '--surface-card']) {
        const base = color(surface, variables);
        const alpha = Number(opacity) / 100;
        const painted = tint.map((channel, index) => channel * alpha + base[index]! * (1 - alpha));
        const [lower, upper] = [luminance(text), luminance(painted)].sort((a, b) => a - b);
        expect((upper! + 0.05) / (lower! + 0.05), `${theme} ${surface}`).toBeGreaterThanOrEqual(
          4.5
        );
      }
    }
  );
  it('escapes notice text supplied in the redirect URL', async () => {
    const text = '<script>alert(1)</script> Inventory action completed.';
    await show({ notice: text, kind: 'success' });
    const notice = screen.getByText(text);
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice.querySelector('script')).toBeNull();
  });
});

describe('Quarantine resolution forms', () => {
  it.each(['AVAILABLE', 'QUARANTINE', 'DAMAGED'])(
    'submits the selected %s position with write-off custody evidence',
    async (disposition) => {
      lots.mockResolvedValue([{ ...lot, balances: [{ ...available, disposition }] }]);
      ctx.db.user.findMany.mockResolvedValue([
        { id: 'witness', name: 'Witness', title: 'Pharmacist' },
      ]);
      await show();
      const form = screen.getByRole('button', { name: 'Record write-off' }).closest('form')!;
      expect(selectFieldControl(within(form).getByRole('combobox', { name: 'Batch' }))).toHaveValue(
        `${lot.id}:${location.id}:${disposition}`
      );
      fireEvent.change(within(form).getByLabelText('Units'), { target: { value: '10' } });
      fireEvent.change(within(form).getByLabelText('Proof of disposal'), {
        target: { value: 'certificate-1' },
      });
      fireEvent.change(within(form).getByLabelText('Reason'), {
        target: { value: 'Damaged stock' },
      });
      fireEvent.change(within(form).getByLabelText(/Witness PIN/), {
        target: { value: '2468' },
      });
      fireEvent.submit(form);
      await waitFor(() =>
        expect(mocks.writeOff).toHaveBeenCalledExactlyOnceWith({
          branchId: branch.id,
          inventoryLotId: lot.id,
          stockLocationId: location.id,
          disposition,
          units: 10,
          witnessId: 'witness',
          witnessPin: '2468',
          reason: 'Damaged stock',
          evidenceRef: 'certificate-1',
          idempotencyKey: expect.stringMatching(/^ui-writeoff:/),
        })
      );
      await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
    }
  );

  it('offers only assigned colleagues with a PIN and asks for the witness PIN (DEV-628)', async () => {
    ctx.db.user.findMany.mockResolvedValue([
      { id: 'witness', name: 'Witness', title: 'Pharmacist' },
    ]);
    await show();
    expect(ctx.db.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { not: 'user' },
          pharmacyBranchAssignments: {
            some: { organizationId: 'org', branchId: branch.id, active: true },
          },
          restaurantStaffProfiles: expect.anything(),
        }),
      })
    );
    const form = screen.getByRole('button', { name: 'Record write-off' }).closest('form')!;
    const pin = within(form).getByLabelText(/Witness PIN/);
    expect(pin).toHaveAttribute('type', 'password');
    expect(pin).toBeRequired();
  });

  it('lets a solo owner or sole pharmacist witness with their own PIN (DEV-628)', async () => {
    mocks.witnessOptions.mockResolvedValueOnce({ witnesses: [], soloSelfWitness: true });
    await show();
    const form = screen.getByRole('button', { name: 'Record write-off' }).closest('form')!;
    expect(
      selectFieldControl(within(form).getByRole('combobox', { name: 'Witness for this write-off' }))
    ).toHaveValue('user');
    expect(within(form).getByText(/Confirm with your own PIN/)).toBeInTheDocument();
  });

  it.each([true, false])(
    'requires an authenticator code for a write-off witness (solo: %s)',
    async (soloSelfWitness) => {
      ctx.db.organization.findFirst.mockResolvedValueOnce({ requireApprovalAuthenticator: true });
      mocks.witnessOptions.mockResolvedValueOnce({
        soloSelfWitness,
        witnesses: soloSelfWitness ? [] : [{ id: 'witness', name: 'Witness', title: 'Pharmacist' }],
      });
      await show();
      const form = screen.getByRole('button', { name: 'Record write-off' }).closest('form')!;
      const field = within(form).getByLabelText(/Witness authenticator code/i);
      expect(field).toHaveAttribute('pattern', '[0-9]{6}');
      expect(field).toHaveAttribute('maxlength', '6');
      expect(within(form).getByText(/6-digit code/)).toBeInTheDocument();
    }
  );

  it('explains who can witness when nobody eligible is assigned (DEV-628)', async () => {
    await show();
    expect(screen.queryByRole('button', { name: 'Record write-off' })).not.toBeInTheDocument();
    expect(
      screen.getByText(/colleague assigned to\s+this branch who has a PIN/)
    ).toBeInTheDocument();
  });

  it('submits a manual hold release even when no available stock remains', async () => {
    lots.mockResolvedValue([{ ...lot, balances: [{ ...available, disposition: 'QUARANTINE' }] }]);
    mocks.holds.mockResolvedValue(
      new Map([
        [
          `${lot.id}:${location.id}`,
          { safetyUnits: 34, inventoryUnits: 0, recallUnits: 0, releaseLimitUnits: 34, placed: [] },
        ],
      ])
    );
    await show();
    const form = screen.getByRole('button', { name: 'Release manual hold' }).closest('form')!;
    fireEvent.change(within(form).getByLabelText('Units'), { target: { value: '10' } });
    fireEvent.change(within(form).getByLabelText('Clearance reason'), {
      target: { value: 'Inspection passed' },
    });
    fireEvent.submit(form);
    await waitFor(() =>
      expect(mocks.release).toHaveBeenCalledExactlyOnceWith({
        branchId: branch.id,
        inventoryLotId: lot.id,
        stockLocationId: location.id,
        units: 10,
        reason: 'Inspection passed',
        idempotencyKeyPrefix: expect.stringMatching(/^ui-quarantine-release:/),
      })
    );
    await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
  });

  describe('DEV-1052 hold ownership', () => {
    const held = { ...lot, balances: [{ ...available, disposition: 'QUARANTINE' }] };
    const at = `${lot.id}:${location.id}`;
    const placedAt = new Date('2026-11-20T09:00:00.000Z');
    const safetyHold = {
      safetyUnits: 34,
      inventoryUnits: 0,
      recallUnits: 0,
      releaseLimitUnits: 34,
      placed: [{ authority: 'SAFETY', origin: 'MANUAL', actorName: 'Dr Ayesha', at: placedAt }],
    };
    const REFUSAL =
      'This stock is held by pharmacy safety. Only someone with the safety permission can release it.';
    /** The viewer holds exactly these pharmacy permissions. */
    function viewerHolds(...actions: string[]) {
      mocks.can.mockImplementation(async (_subject: unknown, action: string) =>
        actions.includes(action)
      );
    }
    function fillRelease(units: string) {
      const form = screen.getByRole('button', { name: 'Release manual hold' }).closest('form')!;
      fireEvent.change(within(form).getByLabelText('Units'), { target: { value: units } });
      fireEvent.change(within(form).getByLabelText('Clearance reason'), {
        target: { value: 'Lab cleared' },
      });
      fireEvent.submit(form);
    }

    it('keeps the six remaining disposal units visible but offers no manual release with both permissions', async () => {
      lots.mockResolvedValue([
        {
          ...held,
          balances: [{ ...held.balances[0], onHandUnits: 6, sealedPacks: 0, looseUnits: 6 }],
        },
      ]);
      mocks.holds.mockResolvedValue(
        new Map([[at, { ...safetyHold, safetyUnits: 6, releaseLimitUnits: 0 }]])
      );
      await show();
      expect(screen.getByText(/Safety hold · 6 units · Dr Ayesha/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Release manual hold' })).not.toBeInTheDocument();
    });

    it('caps the inventory permission message and picker without reducing either ownership count', async () => {
      viewerHolds('pharmacy:inventory');
      lots.mockResolvedValue([held]);
      mocks.holds.mockResolvedValue(
        new Map([
          [at, { ...safetyHold, safetyUnits: 24, inventoryUnits: 10, releaseLimitUnits: 5 }],
        ])
      );
      await show();
      expect(screen.getByText(/Safety hold · 24 units/)).toBeInTheDocument();
      expect(screen.getByText(/Inventory hold · 10 units/)).toBeInTheDocument();
      expect(screen.getByText(/You can release 5 units/)).toBeInTheDocument();
      expect(screen.getByRole('option', { name: /up to 5 units/, hidden: true })).toBeTruthy();
    });

    it('offers no release if the held balance disappeared from the later read', async () => {
      lots.mockResolvedValue([held]);
      await show();
      expect(screen.getByText('Safety hold · 34 units · no recorded owner')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Release manual hold' })).not.toBeInTheDocument();
    });

    it('does not offer a larger balance observed after the lot page was read', async () => {
      lots.mockResolvedValue([held]);
      mocks.holds.mockResolvedValue(
        new Map([[at, { ...safetyHold, safetyUnits: 35, releaseLimitUnits: 35 }]])
      );
      await show();
      expect(screen.queryByRole('button', { name: 'Release manual hold' })).not.toBeInTheDocument();
    });

    it('shows who placed each hold and under which authority', async () => {
      lots.mockResolvedValue([held]);
      mocks.holds.mockResolvedValue(
        new Map([
          [
            at,
            {
              safetyUnits: 20,
              inventoryUnits: 10,
              recallUnits: 4,
              releaseLimitUnits: 30,
              placed: [
                ...safetyHold.placed,
                { authority: 'INVENTORY', origin: 'EXPIRY', actorName: 'Bilal', at: placedAt },
              ],
            },
          ],
        ])
      );
      await show();
      expect(mocks.holds).toHaveBeenCalledWith(ctx.db, {
        organizationId: 'org',
        branchId: branch.id,
        lotIds: [lot.id],
      });
      expect(
        screen.getByText('Safety hold · 20 units · Dr Ayesha, 2026-11-20 (placed by hand)')
      ).toBeInTheDocument();
      expect(
        screen.getByText('Inventory hold · 10 units · Bilal, 2026-11-20 (expiry check)')
      ).toBeInTheDocument();
      expect(screen.getByText(/Recall hold · 4 units/)).toBeInTheDocument();
      // Both permissions: everything but the recall units is offered.
      expect(screen.getByRole('option', { name: /up to 30 units/, hidden: true })).toBeTruthy();
    });

    it('offers no release of a safety hold to someone with only the inventory permission', async () => {
      viewerHolds('pharmacy:inventory');
      lots.mockResolvedValue([held]);
      mocks.holds.mockResolvedValue(new Map([[at, safetyHold]]));
      await show();
      expect(screen.getByText(/Safety hold · 34 units · Dr Ayesha/)).toBeInTheDocument();
      expect(screen.getByText(REFUSAL)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Release manual hold' })).not.toBeInTheDocument();
    });

    it('treats a hold with no recorded owner as a safety hold', async () => {
      viewerHolds('pharmacy:inventory');
      lots.mockResolvedValue([held]);
      await show();
      expect(screen.getByText('Safety hold · 34 units · no recorded owner')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Release manual hold' })).not.toBeInTheDocument();
    });

    it('offers an inventory-only viewer just the inventory-owned units of a mixed lot', async () => {
      viewerHolds('pharmacy:inventory');
      lots.mockResolvedValue([held]);
      mocks.holds.mockResolvedValue(
        new Map([[at, { ...safetyHold, safetyUnits: 24, inventoryUnits: 10 }]])
      );
      await show();
      expect(screen.getByRole('option', { name: /up to 10 units/, hidden: true })).toBeTruthy();
      expect(
        screen.getByText(
          'You can release 10 units. The safety hold can be released only by someone with the safety permission.'
        )
      ).toBeInTheDocument();
    });

    it('sends a safety-only viewer through the safety release procedure', async () => {
      viewerHolds('pharmacy:safety');
      lots.mockResolvedValue([held]);
      mocks.holds.mockResolvedValue(new Map([[at, safetyHold]]));
      await show();
      fillRelease('34');
      await waitFor(() =>
        expect(mocks.releaseSafety).toHaveBeenCalledExactlyOnceWith({
          branchId: branch.id,
          inventoryLotId: lot.id,
          stockLocationId: location.id,
          units: 34,
          reason: 'Lab cleared',
          idempotencyKeyPrefix: expect.stringMatching(/^ui-quarantine-release:/),
        })
      );
      expect(mocks.release).not.toHaveBeenCalled();
    });

    it("repeats the server's plain refusal when a release is refused", async () => {
      const { TRPCError } = await import('@trpc/server');
      const { PharmacyInventoryError } = await import('@/lib/pharmacy/inventory');
      lots.mockResolvedValue([held]);
      mocks.holds.mockResolvedValue(new Map([[at, safetyHold]]));
      mocks.release.mockRejectedValue(
        new TRPCError({
          code: 'FORBIDDEN',
          message: REFUSAL,
          cause: new PharmacyInventoryError('QUARANTINE_RELEASE_REFUSED', REFUSAL),
        })
      );
      await show();
      fillRelease('34');
      await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
      const target = new URL(mocks.redirect.mock.calls[0]![0] as string, 'https://x.test');
      expect(target.searchParams.get('kind')).toBe('error');
      expect(target.searchParams.get('notice')).toBe(REFUSAL);
    });
  });

  it('never offers a damaged hold for release back to sale', async () => {
    lots.mockResolvedValue([{ ...lot, balances: [{ ...available, disposition: 'DAMAGED' }] }]);
    await show();
    expect(screen.queryByRole('button', { name: 'Release manual hold' })).not.toBeInTheDocument();
  });

  it.each(['RECALLED', 'QUARANTINED'])('hides manual release for a %s batch', async (state) => {
    lots.mockResolvedValue([
      {
        ...lot,
        batch: { ...lot.batch, state },
        balances: [{ ...available, disposition: 'QUARANTINE' }],
      },
    ]);
    await show();
    expect(screen.queryByRole('button', { name: 'Release manual hold' })).not.toBeInTheDocument();
  });

  it('keeps available and quarantine options distinct at the same location', async () => {
    lots.mockResolvedValue([
      {
        ...lot,
        balances: [available, { ...available, disposition: 'QUARANTINE' }],
      },
    ]);
    ctx.db.user.findMany.mockResolvedValue([
      { id: 'witness', name: 'Witness', title: 'Pharmacist' },
    ]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await show();
      const form = screen.getByRole('button', { name: 'Record write-off' }).closest('form')!;
      expect(
        within(form)
          .getAllByRole('option', { hidden: true })
          .map((option) => (option as HTMLOptionElement).value)
      ).toEqual([
        `${lot.id}:${location.id}:AVAILABLE`,
        `${lot.id}:${location.id}:QUARANTINE`,
        'witness',
      ]);
      expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key/);
    } finally {
      errors.mockRestore();
    }
  });
});
afterEach(cleanup);

describe('Inventory pack-action integration', () => {
  it('passes exact lot/location balances and preserves FEFO query and available totals', async () => {
    await show();
    expect(mocks.form.mock.calls[0][0]).toEqual({
      branchId: branch.id,
      inventoryLotId: lot.id,
      stockLocationId: location.id,
      medicineName: 'Medicine A',
      batchNumber: 'B-100',
      locationName: 'Rack',
      sealedPacks: 3,
      looseUnits: 4,
      unitsPerPack: 10,
      onHandUnits: 34,
      expiresAt: '2099-01-01T00:00:00.000Z',
      unavailableReason: null,
      observedAt: expect.any(Number),
    });
    // One page (50 lots) of each list is asked of the server, never the whole branch.
    // The fourth read opens the recall picker on the first 20 batches, stock or not.
    expect(mocks.lotPage).toHaveBeenCalledTimes(4);
    expect(mocks.lotPage.mock.calls.map(([input]) => input)).toEqual([
      { branchId: branch.id, status: 'sellable', page: 1 },
      { branchId: branch.id, status: 'expired', page: 1 },
      { branchId: branch.id, status: 'held', page: 1 },
      { branchId: branch.id, status: 'all', sort: 'medicine', pageSize: 20, page: 1, search: '' },
    ]);
    expect(screen.getByText('34 units · 3 sealed + 4 loose')).toBeVisible();
    expect(nearExpiry).toHaveBeenCalledExactlyOnceWith({ branchId: branch.id });
    expect(screen.getByRole('link', { name: 'Past stock imports' })).toHaveAttribute(
      'href',
      '/pharmacy/inventory/imports'
    );
    expect(screen.queryByText(/awaiting verification/i)).not.toBeInTheDocument();
  });

  it('shows available stock as boxes + strips with the tablet total (DEV-727)', async () => {
    lots.mockResolvedValue([
      {
        ...lot,
        packLevelId: 'box',
        unitsPerPack: 100,
        packLevel: {
          presentation: {
            dosageForm: 'Tablet',
            packLevels: [
              { id: 'box', level: 'BOX', parentPackLevelId: null, unitsPerParent: 1 },
              { id: 'strip', level: 'STRIP', parentPackLevelId: 'box', unitsPerParent: 10 },
              { id: 'tab', level: 'UNIT', parentPackLevelId: 'strip', unitsPerParent: 10 },
            ],
          },
        },
        balances: [{ ...available, onHandUnits: 570, sealedPacks: 5, looseUnits: 70 }],
      },
    ]);
    await show();
    expect(screen.getByText('5 boxes + 7 strips (570 tabs) · 5 sealed + 70 loose')).toBeVisible();
    expect(screen.queryByText(/570 units/)).not.toBeInTheDocument();
  });

  it.each([
    ['RECALLED', 'Batch is recalled.'],
    ['QUARANTINED', 'Batch is set aside.'],
  ])('disables batch state %s', async (state, reason) => {
    lots.mockResolvedValue([{ ...lot, batch: { ...lot.batch, state } }]);
    await show();
    expect(mocks.form.mock.calls[0][0].unavailableReason).toBe(reason);
  });

  it('excludes held and zero-unit balances from actions', async () => {
    lots.mockResolvedValue([
      {
        ...lot,
        balances: [
          { ...available, disposition: 'QUARANTINE' },
          { ...available, stockLocationId: 'empty', onHandUnits: 0, sealedPacks: 0, looseUnits: 0 },
        ],
      },
    ]);
    await show();
    expect(mocks.form).not.toHaveBeenCalled();
    expect(screen.getByText(/No available batches yet/)).toBeVisible();
  });

  it('keeps an unreceived lot disabled', async () => {
    lots.mockResolvedValue([{ ...lot, receivedAt: null }]);
    await show();
    expect(mocks.form.mock.calls[0][0].unavailableReason).toBe('Stock has not been received.');
  });

  it('keeps an inactive location disabled', async () => {
    lots.mockResolvedValue([
      { ...lot, balances: [{ ...available, location: { ...location, active: false } }] },
    ]);
    await show();
    expect(mocks.form.mock.calls[0][0].unavailableReason).toBe('Stock location is inactive.');
  });

  it('preserves session denial without adding a role-based grant', async () => {
    ctx.session.user.status = 'INACTIVE';
    await show();
    expect(mocks.form.mock.calls[0][0].unavailableReason).toMatch(/account is no longer active/);
  });

  it('shows no action or inventory read without the module', async () => {
    mocks.module.mockReturnValue(false);
    await show();
    expect(screen.getByText('Inventory module unavailable')).toBeVisible();
    expect(mocks.form).not.toHaveBeenCalled();
    expect(mocks.lotPage).not.toHaveBeenCalled();
  });
});

describe('Stock location creation access (issue #976)', () => {
  function locationForm() {
    return screen.getByRole('button', { name: 'Create location' }).closest('form')!;
  }

  function fillAndSubmit(form: HTMLFormElement) {
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Front store' } });
    fireEvent.change(within(form).getByLabelText('Location code'), { target: { value: 'FS-1' } });
    fireEvent.submit(form);
  }

  function redirectedNotice() {
    const destination = new URL(String(mocks.redirect.mock.calls[0]?.[0]), 'http://localhost');
    return {
      notice: destination.searchParams.get('notice'),
      kind: destination.searchParams.get('kind'),
    };
  }

  it('checks the same pharmacy:inventory capability the createLocation procedure enforces', async () => {
    await show();
    expect(mocks.can).toHaveBeenCalledWith(
      ctx.session.user,
      'pharmacy:inventory',
      undefined,
      expect.objectContaining({ db: ctx.db, source: 'TRPC', ip: '203.0.113.7' })
    );
    expect(screen.getByRole('button', { name: 'Create location' })).toBeVisible();
  });

  it('J23: refuses a user without inventory access and reads no stock', async () => {
    mocks.can.mockResolvedValue(false);
    await show();
    expect(screen.getByText('You don’t have inventory access — ask an owner.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Create location' })).not.toBeInTheDocument();
    // Nothing is read for the refused viewer: no branch list, lots, counts or transfers.
    expect(mocks.assigned).not.toHaveBeenCalled();
    expect(nearExpiry).not.toHaveBeenCalled();
    expect(mocks.lotPage).not.toHaveBeenCalled();
    expect(lots).not.toHaveBeenCalled();
    expect(ctx.db.pharmacyBranch.findMany).not.toHaveBeenCalled();
    expect(ctx.db.pharmacyInventoryCount.findMany).not.toHaveBeenCalled();
    expect(ctx.db.pharmacyInterbranchTransfer.findMany).not.toHaveBeenCalled();
    expect(ctx.db.pharmacyRecallNotice.findMany).not.toHaveBeenCalled();
    expect(ctx.db.pharmacyStockSignal.findMany).not.toHaveBeenCalled();
    expect(screen.queryByText('Medicine A')).toBeNull();
    expect(screen.queryByText(/B-100/)).toBeNull();
  });

  it('J23: still shows the Create location form to a user with inventory access', async () => {
    await show();
    expect(screen.getByRole('button', { name: 'Create location' })).toBeVisible();
    expect(screen.getAllByText('Rack').length).toBeGreaterThan(0);
  });

  it('maps a FORBIDDEN rejection to the inventory-access message', async () => {
    const { TRPCError } = await import('@trpc/server');
    await show();
    const form = locationForm();
    // Access is revoked between render and submit.
    mocks.can.mockResolvedValue(false);
    mocks.createLocation.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'You do not have permission for this action.' })
    );
    fillAndSubmit(form);
    await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
    expect(redirectedNotice()).toEqual({
      notice: 'You don’t have inventory access — ask an owner.',
      kind: 'error',
    });
  });

  it('keeps a FORBIDDEN rejection generic when the user does hold inventory access', async () => {
    const { TRPCError } = await import('@trpc/server');
    await show();
    mocks.createLocation.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside this workspace.' })
    );
    fillAndSubmit(locationForm());
    await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
    expect(redirectedNotice()).toEqual({
      notice: 'The inventory action could not be completed. Review the fields and try again.',
      kind: 'error',
    });
  });

  it('keeps other failures generic and never leaks the server message', async () => {
    await show();
    mocks.createLocation.mockRejectedValue(new Error('unique constraint on code'));
    fillAndSubmit(locationForm());
    await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
    const { notice } = redirectedNotice();
    expect(notice).toBe(
      'The inventory action could not be completed. Review the fields and try again.'
    );
    expect(String(mocks.redirect.mock.calls[0]?.[0])).not.toContain('unique constraint');
  });

  it('keeps a FORBIDDEN recall refusal generic because recalls need pharmacy:safety', async () => {
    const { TRPCError } = await import('@trpc/server');
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([
      {
        id: 'recall-1',
        reference: 'RC-1',
        reason: 'Contamination',
        status: 'OPEN',
        acknowledgements: [],
      },
    ]);
    // The viewer reaches the page on inventory access but lacks pharmacy:safety.
    mocks.can.mockImplementation(
      async (_subject: unknown, action: string) => action === 'pharmacy:inventory'
    );
    mocks.acknowledgeRecall.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
    await show();
    fireEvent.submit(screen.getByRole('button', { name: 'Acknowledge branch' }).closest('form')!);
    await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
    expect(mocks.acknowledgeRecall).toHaveBeenCalledExactlyOnceWith({
      branchId: branch.id,
      recallNoticeId: 'recall-1',
    });
    expect(redirectedNotice()).toEqual({
      notice: 'The inventory action could not be completed. Review the fields and try again.',
      kind: 'error',
    });
  });
});

describe('RC3 recall refusals on the inventory page', () => {
  const openRecall = {
    id: 'recall-1',
    reference: 'RC-1',
    reason: 'Contamination',
    status: 'OPEN',
    acknowledgements: [],
  };
  const noticeOf = () => {
    const destination = new URL(String(mocks.redirect.mock.calls[0]?.[0]), 'http://localhost');
    return {
      notice: destination.searchParams.get('notice'),
      kind: destination.searchParams.get('kind'),
    };
  };

  it("shows the server's plain refusal when close is refused for a branch the person does not work at", async () => {
    const { TRPCError } = await import('@trpc/server');
    const { RECALL_ALL_BRANCHES_REFUSAL } = await import('@/lib/pharmacy/recall-refusal');
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([openRecall]);
    mocks.closeRecall.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: RECALL_ALL_BRANCHES_REFUSAL })
    );
    await show();
    fireEvent.submit(
      screen.getByRole('button', { name: 'Close once stock is accounted for' }).closest('form')!
    );
    await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
    expect(noticeOf()).toEqual({ notice: RECALL_ALL_BRANCHES_REFUSAL, kind: 'error' });
  });

  it("shows the server's plain refusal for acknowledging at another branch", async () => {
    const { TRPCError } = await import('@trpc/server');
    const { RECALL_ACKNOWLEDGE_REFUSAL } = await import('@/lib/pharmacy/recall-refusal');
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([openRecall]);
    mocks.acknowledgeRecall.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: RECALL_ACKNOWLEDGE_REFUSAL })
    );
    await show();
    fireEvent.submit(screen.getByRole('button', { name: 'Acknowledge branch' }).closest('form')!);
    await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
    expect(noticeOf()).toEqual({ notice: RECALL_ACKNOWLEDGE_REFUSAL, kind: 'error' });
  });

  it('never passes a raw internal message through', async () => {
    const { TRPCError } = await import('@trpc/server');
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([openRecall]);
    mocks.closeRecall.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'relation "pharmacy_recall_notices" is locked' })
    );
    await show();
    fireEvent.submit(
      screen.getByRole('button', { name: 'Close once stock is accounted for' }).closest('form')!
    );
    await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
    expect(noticeOf().notice).toBe(
      'The inventory action could not be completed. Review the fields and try again.'
    );
  });

  it('disables close, and says why, for staff who do not work at every branch the recall touches', async () => {
    const { RECALL_ALL_BRANCHES_REFUSAL } = await import('@/lib/pharmacy/recall-refusal');
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([openRecall]);
    mocks.reach.mockResolvedValue({ all: false, branchIds: new Set([branch.id]) });
    mocks.noticeBranches.mockResolvedValue(new Set([branch.id, 'branch-other']));
    await show();
    expect(
      screen.getByRole('button', { name: 'Close once stock is accounted for' })
    ).toBeDisabled();
    expect(screen.getByText(RECALL_ALL_BRANCHES_REFUSAL)).toBeVisible();
    // their own branch can still be acknowledged
    expect(screen.getByRole('button', { name: 'Acknowledge branch' })).toBeEnabled();
  });

  it('counts acknowledgements against the active branches the recall touches, not every branch', async () => {
    // three active branches in the organisation, but the recall touches only two of them
    ctx.db.pharmacyBranch.findMany.mockResolvedValue([
      branch,
      { ...branch, id: 'branch-b' },
      { ...branch, id: 'branch-c' },
    ]);
    mocks.toAcknowledge.mockResolvedValue(
      new Map([['recall-1', new Set([branch.id, 'branch-b'])]])
    );
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([
      {
        ...openRecall,
        acknowledgements: [{ branchId: branch.id }, { branchId: 'branch-inactive' }],
      },
    ]);
    await show();
    expect(screen.getByText(/· 1\/2 branches acknowledged/)).toBeVisible();
    expect(screen.queryByText(/\/3 branches/)).toBeNull();
  });

  it('says there is no branch to acknowledge when the recall touches no active branch', async () => {
    mocks.toAcknowledge.mockResolvedValue(new Map([['recall-1', new Set<string>()]]));
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([openRecall]);
    await show();
    expect(screen.getByText(/· No branch to acknowledge/)).toBeVisible();
    expect(screen.queryByText(/0\/0 branches/)).toBeNull();
  });

  it('offers no Acknowledge button when the recall touches no active branch', async () => {
    mocks.toAcknowledge.mockResolvedValue(new Map([['recall-1', new Set<string>()]]));
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([openRecall]);
    await show();
    expect(screen.queryByRole('button', { name: 'Acknowledge branch' })).toBeNull();
  });

  it('offers no Acknowledge button at a branch that holds none of the recalled stock, and says so without naming another branch', async () => {
    const { RECALL_NOTHING_HERE_REFUSAL } = await import('@/lib/pharmacy/recall-refusal');
    mocks.toAcknowledge.mockResolvedValue(new Map([['recall-1', new Set(['branch-other'])]]));
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([openRecall]);
    await show();
    expect(screen.queryByRole('button', { name: 'Acknowledge branch' })).toBeNull();
    expect(screen.getByText(RECALL_NOTHING_HERE_REFUSAL)).toBeVisible();
    expect(screen.queryByText(/branch-other/)).toBeNull();
  });

  it("shows the server's plain state sentence when an acknowledgement is refused for state", async () => {
    const { TRPCError } = await import('@trpc/server');
    const { RECALL_NOTHING_HERE_REFUSAL } = await import('@/lib/pharmacy/recall-refusal');
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([openRecall]);
    mocks.acknowledgeRecall.mockRejectedValue(
      new TRPCError({ code: 'BAD_REQUEST', message: RECALL_NOTHING_HERE_REFUSAL })
    );
    await show();
    fireEvent.submit(screen.getByRole('button', { name: 'Acknowledge branch' }).closest('form')!);
    await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
    expect(noticeOf()).toEqual({ notice: RECALL_NOTHING_HERE_REFUSAL, kind: 'error' });
  });

  it('says plainly that the branch already acknowledged when the repeat comes back as a duplicate conflict', async () => {
    const { TRPCError } = await import('@trpc/server');
    const { RECALL_ALREADY_ACKNOWLEDGED_REFUSAL } = await import('@/lib/pharmacy/recall-refusal');
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([openRecall]);
    mocks.acknowledgeRecall.mockRejectedValue(
      new TRPCError({ code: 'CONFLICT', message: 'A record with these details already exists.' })
    );
    await show();
    fireEvent.submit(screen.getByRole('button', { name: 'Acknowledge branch' }).closest('form')!);
    await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
    expect(noticeOf()).toEqual({ notice: RECALL_ALREADY_ACKNOWLEDGED_REFUSAL, kind: 'error' });
  });

  it('reads the touched branches once for every open recall', async () => {
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue(
      ['recall-1', 'recall-2', 'recall-3'].map((id) => ({ ...openRecall, id }))
    );
    await show();
    expect(mocks.noticeBranchesFor).toHaveBeenCalledTimes(1);
    expect(mocks.noticeBranchesFor.mock.calls[0]?.[2].map((n: { id: string }) => n.id)).toEqual([
      'recall-1',
      'recall-2',
      'recall-3',
    ]);
    expect(mocks.toAcknowledge).toHaveBeenCalledTimes(1);
  });

  it('disables acknowledging, and says why, at a branch the person does not work at', async () => {
    const { RECALL_ACKNOWLEDGE_REFUSAL } = await import('@/lib/pharmacy/recall-refusal');
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([openRecall]);
    mocks.reach.mockResolvedValue({ all: false, branchIds: new Set(['branch-other']) });
    await show();
    expect(screen.getByRole('button', { name: 'Acknowledge branch' })).toBeDisabled();
    expect(screen.getByText(RECALL_ACKNOWLEDGE_REFUSAL)).toBeVisible();
  });

  it('keeps the untracked-stock notice for stock a medicine recall already quarantined', async () => {
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([
      { ...openRecall, medicineId: 'medicine' },
    ]);
    mocks.untracked.mockResolvedValue(
      new Map([
        [
          'medicine',
          [
            {
              medicineId: 'medicine',
              branchId: branch.id,
              branchName: 'Main',
              stockLocationId: 'rack',
              locationName: 'Rack',
              onHandUnits: 0,
              quarantinedUnits: 20,
              lotCount: 1,
            },
          ],
        ],
      ])
    );
    await show();
    expect(mocks.untracked).toHaveBeenCalledWith(
      expect.anything(),
      'org',
      ['medicine'],
      [branch.id],
      { includeQuarantined: true }
    );
    expect(screen.getByText('20 units quarantined, check by hand')).toBeVisible();
  });

  it('keeps both buttons enabled for someone who reaches every branch', async () => {
    ctx.db.pharmacyRecallNotice.findMany.mockResolvedValue([openRecall]);
    mocks.noticeBranches.mockResolvedValue(new Set([branch.id, 'branch-other']));
    await show();
    expect(screen.getByRole('button', { name: 'Close once stock is accounted for' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Acknowledge branch' })).toBeEnabled();
  });
});

describe('DEV-660 — only assigned branches are offered', () => {
  const other = { id: 'branch-other', name: 'Other', city: 'Lahore' };

  it('explains a missing assignment and reads no stock', async () => {
    mocks.assigned.mockResolvedValue(new Set());
    await show();
    expect(screen.getByText('Branch assignment required')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Open branch assignments' })).toBeNull();
    expect(nearExpiry).not.toHaveBeenCalled();
    expect(mocks.lotPage).not.toHaveBeenCalled();
  });

  it('links an ADMIN session that is admitted to no branch to the assignment page', async () => {
    mocks.assigned.mockResolvedValue(new Set());
    Object.assign(ctx.session.user, { role: 'ADMIN' });
    await show();
    expect(screen.getByRole('link', { name: 'Open branch assignments' })).toHaveAttribute(
      'href',
      '/pharmacy/settings/branches'
    );
    expect(nearExpiry).not.toHaveBeenCalled();
  });

  it('reads no stock directly when the gated branch read refuses', async () => {
    nearExpiry.mockRejectedValue(new Error('Branch is outside your scope.'));
    await expect(
      PharmacyInventoryPage({ searchParams: Promise.resolve({ branch: branch.id }) })
    ).rejects.toThrow('Branch is outside your scope.');
    expect(mocks.lotPage).not.toHaveBeenCalled();
  });

  it('offers to receive a transfer only at its destination branch', async () => {
    ctx.db.pharmacyBranch.findMany.mockResolvedValue([branch, other]);
    const lines = [{ id: 'line-1', quantityUnits: 5, receivedUnits: 0 }];
    ctx.db.pharmacyInterbranchTransfer.findMany.mockResolvedValue([
      {
        id: 'outbound',
        fromBranchId: branch.id,
        toBranchId: other.id,
        status: 'DISPATCHED',
        lines,
      },
      { id: 'inbound', fromBranchId: other.id, toBranchId: branch.id, status: 'DISPATCHED', lines },
    ]);
    await show();
    const receive = screen.getAllByRole('button', { name: 'Receive remaining' });
    expect(receive).toHaveLength(1);
    const form = receive[0]!.closest('form')!;
    expect(form.querySelector('input[name="transferId"]')).toHaveValue('inbound');
    expect(form.querySelector('input[name="branchId"]')).toHaveValue(branch.id);
  });

  it('opens an assigned branch instead of an unassigned one named in the URL', async () => {
    ctx.db.pharmacyBranch.findMany.mockResolvedValue([branch, other]);
    const page = await PharmacyInventoryPage({
      searchParams: Promise.resolve({ branch: other.id }),
    });
    await act(async () => {
      render(page);
    });
    expect(nearExpiry).toHaveBeenCalledExactlyOnceWith({ branchId: branch.id });
    const branchSelect = screen.getByRole('combobox', { name: 'Branch' });
    expect(
      within(selectFieldControl(branchSelect)).queryByRole('option', {
        hidden: true,
        name: /Other/,
      })
    ).toBeNull();
    expect(
      within(selectFieldControl(branchSelect)).getByRole('option', { hidden: true, name: /Main/ })
    ).toBeInTheDocument();
  });
});

describe('expiry advice in context (DEV-594)', () => {
  function asOwner() {
    (ctx.session.user as { role?: string }).role = 'ADMIN';
  }

  it('links an owner from near-expiry stock to the expiry advisor for this branch', async () => {
    asOwner();
    await show();
    expect(screen.getByRole('link', { name: 'Expiry advice' })).toHaveAttribute(
      'href',
      `/pharmacy/reports/operations?branch=${branch.id}#expiry-advisor`
    );
    expect(mocks.can).toHaveBeenCalledWith(
      ctx.session.user,
      'reports:financial',
      undefined,
      expect.objectContaining({ db: ctx.db })
    );
  });

  it('offers no advisor link to a member the advisor would refuse', async () => {
    await show();
    expect(screen.queryByRole('link', { name: 'Expiry advice' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Act on expiring stock' })).toBeVisible();
  });

  it('offers no advisor link without financial report access', async () => {
    asOwner();
    mocks.can.mockImplementation(
      async (_user: unknown, action: string) => action !== 'reports:financial'
    );
    await show();
    expect(screen.queryByRole('link', { name: 'Expiry advice' })).not.toBeInTheDocument();
  });

  it('offers no advisor link when Pharmacy Reports is not in the package', async () => {
    asOwner();
    mocks.module.mockImplementation(
      (_entitlements: unknown, key: string) => key !== 'pharmacy-reports'
    );
    await show();
    expect(screen.queryByRole('link', { name: 'Expiry advice' })).not.toBeInTheDocument();
  });
});

describe('opening stock entry point (DEV-46)', () => {
  it('uses the same opening-stock importer from the header and empty inventory', async () => {
    lots.mockResolvedValue([]);
    await show();
    const links = screen.getAllByRole('link', { name: 'Import opening stock' });
    expect(links).toHaveLength(2);
    for (const link of links)
      expect(link).toHaveAttribute('href', `/pharmacy/inventory/import?branch=${branch.id}`);
    expect(screen.getByRole('link', { name: 'Receive supplier delivery' })).toHaveAttribute(
      'href',
      '/pharmacy/purchasing/receiving'
    );
    expect(screen.queryByRole('link', { name: 'Receive opening stock' })).toBeNull();
    for (const link of screen.getAllByRole('link'))
      expect(link.getAttribute('href') ?? '').not.toMatch(/\/pharmacy\/inventory\/counts/);
  });
});

describe('near-expiry value at risk (DEV-965)', () => {
  const bucket = { bucketDays: 30, units: 1250, withinSupplierReturnWindow: false };

  it('shows units, not a PKR figure, when the server withholds the value', async () => {
    nearExpiry.mockResolvedValue([{ ...bucket, valueAtRiskMinor: null }]);
    await show();
    const card = screen.getByText('Available stock expiring within 30 days').parentElement!;
    expect(within(card).getByText('1,250 units')).toBeVisible();
    expect(within(card).getByText(/^At risk ·/)).toBeVisible();
    expect(card.textContent).not.toMatch(/PKR|Rs/);
  });

  it('keeps the PKR value for a caller the server sends it to', async () => {
    nearExpiry.mockResolvedValue([{ ...bucket, valueAtRiskMinor: 480_000 }]);
    await show();
    const card = screen.getByText('Available stock expiring within 30 days').parentElement!;
    expect(within(card).getByText(/1250 units at risk/)).toBeVisible();
    expect(within(card).queryByText('1,250 units')).toBeNull();
    expect(within(card).getByText('At batch cost, sellable stock only')).toBeVisible();
    expect(within(card).getByText('PKR 4,800.00')).toBeVisible();
  });
});

it('DEV-1044 explains the inventory overview in shop language', async () => {
  ctx.db.pharmacyBranch.findMany.mockResolvedValue([{ ...branch, city: 'Not recorded' }]);
  await show();

  expect(screen.getByRole('link', { name: 'Past stock imports' })).toBeVisible();
  expect(screen.getByText('From recorded stock movements')).toBeVisible();
  expect(screen.getByText('Shelf or bin · code RACK-1')).toBeVisible();
  expect(screen.getByText('Stock counts waiting for a second person to approve')).toBeVisible();
  expect(screen.getByText('Stock tasks to do, most urgent first')).toBeVisible();
  expect(document.body).not.toHaveTextContent(
    /Organization-scoped|Working branch|Ledger projection|Distinct co-author required|Ranked by due time|Imported stock references|Main · Not recorded/
  );
});

it('DEV-1044 shows product quantities at the top with no valuation for a storekeeper', async () => {
  await show();
  expect(screen.getByText('Products in stock')).toBeVisible();
  expect(screen.queryByText('Value at cost')).not.toBeInTheDocument();
  expect(screen.queryByText('Value at selling price')).not.toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Inventory', level: 1 })).toBeVisible();
});

it.each([true, false])(
  'DEV-1044 shows accessible stock tables and links to Finance only when the target admits access (%s)',
  async (canOpenFinanceReport) => {
    mocks.stockValuation.mockResolvedValue({
      productCount: 2,
      businessTotal: false,
      canSeeBusinessTotal: true,
      money: {
        costMinor: BigInt(12000),
        costCurrency: 'PKR',
        coveredProductCount: 1,
        sellingMinor: BigInt(16500),
        sellingCurrency: 'PKR',
        expiringMinor: [BigInt(0), BigInt(12000), BigInt(12000)],
        expiredMinor: BigInt(0),
        heldMinor: BigInt(0),
        missingCost: { count: 1, page: 1, lastPage: 1, rows: [{ id: 'soap', name: 'Hand soap' }] },
        unpostedProductCount: 1,
        missingPriceCount: 1,
        unassignedCostMinor: BigInt(0),
        unreceived: {
          count: 1,
          costMinor: BigInt(2000),
          rows: [
            {
              id: 'pending',
              name: 'Expected tablets',
              batchNumber: 'PEND-1',
              costMinor: BigInt(2000),
            },
          ],
        },
        categories: [{ id: 'medicines', name: 'Medicines', costMinor: BigInt(12000) }],
        topProducts: [{ id: 'product', name: 'Medicine A', costMinor: BigInt(12000) }],
        asOf: '2026-11-26T08:00:00.000Z',
        canOpenFinanceReport,
      },
    });
    await show({ missingCost: '1' });
    expect(screen.getByText('Cost recorded and reflected in Finance for 1 product')).toBeVisible();
    expect(screen.getByText(/1 product has some stock with a cost on file/)).toBeVisible();
    expect(screen.getByText('1 product has no cost recorded.')).toBeVisible();
    expect(screen.getByText('PKR 165.00')).toBeVisible();
    expect(screen.getByText(/1 product has stock without a selling price/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'See products without a cost' })).toHaveAttribute(
      'href',
      '/pharmacy/inventory?branch=branch-main&missingCost=1#missing-stock-cost'
    );
    expect(screen.getByText('Hand soap')).toBeVisible();
    expect(screen.getByText('PKR 20.00 in batches with no received date (1)')).toBeVisible();
    expect(screen.getByText('Expected tablets · batch PEND-1 · PKR 20.00')).toBeInTheDocument();
    if (canOpenFinanceReport) {
      expect(screen.getByRole('link', { name: 'Open full valuation in Finance' })).toHaveAttribute(
        'href',
        '/pharmacy/finance?branch=branch-main&ledgerInstant=2026-11-26T08%3A00%3A00.000Z#stock-valuation'
      );
    } else {
      expect(
        screen.queryByRole('link', { name: 'Open full valuation in Finance' })
      ).not.toBeInTheDocument();
      expect(screen.getByText('Value at cost', { selector: '.eyebrow' })).toBeVisible();
    }
    for (const name of ['Value by category table', 'Top 20 products by value table']) {
      const region = screen.getByRole('region', { name, hidden: true });
      expect(region).toHaveAttribute('tabindex', '0');
      expect(within(region).getByRole('table', { hidden: true })).toHaveTextContent('PKR 120.00');
    }
  }
);

it('DEV-1044 keeps the rest of Inventory usable when the stock summary cannot load', async () => {
  mocks.stockValuation.mockRejectedValue(new Error('Synthetic read failure'));
  await show();
  expect(screen.getByText(/stock summary couldn’t load/)).toBeVisible();
  expect(screen.getByRole('region', { name: 'Pharmacy inventory batches' })).toBeVisible();
  expect(screen.queryByText('Value at cost')).not.toBeInTheDocument();
});

it('DEV-1044 keeps the loading and retry messages in shop language', async () => {
  const { default: Loading } = await import('./loading');
  const { default: ErrorState } = await import('./error');

  const loading = render(<Loading />);
  expect(screen.getByRole('status', { name: 'Loading pharmacy inventory' })).toBeVisible();
  expect(screen.getByText('Loading stock levels, expiry dates, and tasks.')).toBeVisible();
  loading.unmount();

  const reset = vi.fn();
  render(<ErrorState reset={reset} />);
  expect(
    screen.getByText('No stock was changed. Check your connection and try again.')
  ).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(reset).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'click' }));
});

it('DEV-1044 renders the branch and stock table while the valuation is still pending', async () => {
  let finish!: (value: unknown) => void;
  mocks.stockValuation.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const page = PharmacyInventoryPage({ searchParams: Promise.resolve({ branch: branch.id }) });
  let rendered = false;
  void page.then(() => {
    rendered = true;
  });
  const valuation = {
    productCount: 26000,
    businessTotal: false,
    canSeeBusinessTotal: false,
    money: null,
  };
  try {
    await waitFor(() => expect(rendered).toBe(true));
    render(await page);
    expect(screen.getByRole('status', { name: 'Loading stock summary' })).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'Branch' })).toBeVisible();
    expect(screen.getByRole('region', { name: 'Pharmacy inventory batches' })).toBeVisible();
    expect(screen.queryByText('26,000')).not.toBeInTheDocument();
  } finally {
    await act(async () => {
      finish(valuation);
      await page;
    });
  }
  expect(await screen.findByText('26,000')).toBeVisible();
});

describe('P08 expired stock stays out of the sell order', () => {
  const expired = {
    ...lot,
    id: 'lot-expired',
    batch: {
      ...lot.batch,
      batchNumber: 'B-OLD',
      expiresAt: new Date('2020-01-01'),
      medicine: { productName: 'Medicine Old', brandName: null, strengths: [] },
    },
    balances: [{ ...available, onHandUnits: 12, sealedPacks: 1, looseUnits: 2 }],
  };
  /** The viewer holds exactly these pharmacy permissions. */
  function viewerHolds(...actions: string[]) {
    mocks.can.mockImplementation(async (_subject: unknown, action: string) =>
      actions.includes(action)
    );
  }

  it('lists an expired lot under quarantine, not first in the sell order or in available units', async () => {
    // Earliest expiry first, as the read orders them: the expired lot comes first.
    lots.mockResolvedValue([expired, lot]);
    await show();

    const sellOrder = screen.getByRole('region', { name: 'Pharmacy inventory batches' });
    expect(within(sellOrder).queryByText('Medicine Old')).not.toBeInTheDocument();
    const firstRow = within(sellOrder).getAllByRole('row')[1]!;
    expect(within(firstRow).getByText('#1')).toBeInTheDocument();
    expect(within(firstRow).getByText('Medicine A')).toBeInTheDocument();

    const summary = screen.getByRole('region', { name: 'Inventory summary' });
    expect(within(summary).getByText('34')).toBeInTheDocument();
    expect(within(summary).getByText('12 expired units not counted')).toBeInTheDocument();

    const quarantine = screen.getByRole('region', { name: 'Expired stock awaiting quarantine' });
    expect(within(quarantine).getByText('Medicine Old')).toBeInTheDocument();
    expect(within(quarantine).getByText('Expired')).toBeInTheDocument();
    expect(within(quarantine).queryByText('Available')).not.toBeInTheDocument();
  });

  it('quarantines the whole expired position through the expiry quarantine', async () => {
    lots.mockResolvedValue([expired, lot]);
    mocks.quarantineExpiring.mockResolvedValue({ replayed: false, held: { quantityUnits: 12 } });
    await show();
    const form = screen.getByRole('button', { name: 'Quarantine expired stock' }).closest('form')!;
    fireEvent.submit(form);
    await waitFor(() =>
      expect(mocks.quarantineExpiring).toHaveBeenCalledExactlyOnceWith({
        branchId: branch.id,
        inventoryLotId: 'lot-expired',
        stockLocationId: location.id,
        units: 12,
        reason: 'Expired: pulled from sale',
        requestKey: expect.stringMatching(/^ui-expired-quarantine:/),
      })
    );
    await waitFor(() =>
      expect(mocks.redirect).toHaveBeenCalledWith(expect.stringContaining('kind=success'))
    );
  });

  it.each([['pharmacy:inventory'], ['pharmacy:safety']])(
    'offers the quarantine to a viewer holding %s',
    async (action) => {
      viewerHolds(action);
      lots.mockResolvedValue([expired]);
      await show();
      expect(screen.getByRole('button', { name: 'Quarantine expired stock' })).toBeInTheDocument();
    }
  );

  it('J23: refuses a counter-only viewer instead of offering the quarantine', async () => {
    viewerHolds('pharmacy:counter');
    lots.mockResolvedValue([expired]);
    await show();
    expect(
      screen.queryByRole('button', { name: 'Quarantine expired stock' })
    ).not.toBeInTheDocument();
    expect(screen.getByText('You don’t have inventory access — ask an owner.')).toBeVisible();
    expect(screen.queryByText('Medicine Old')).toBeNull();
  });

  it('says every available lot has expired instead of the first-run setup prompt', async () => {
    lots.mockResolvedValue([expired]);
    await show();
    expect(screen.queryByRole('region', { name: 'Pharmacy inventory batches' })).toBeNull();
    expect(
      screen.getByText(
        'Nothing here can be sold: every available lot has expired. Quarantine it below.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/No available lots yet/)).not.toBeInTheDocument();
  });
});

describe('P2c lot search and pickers', () => {
  const zeroStock = {
    ...lot,
    id: 'lot-zero',
    batch: { ...lot.batch, id: 'batch-zero', batchNumber: 'B-ZERO' },
    balances: [{ ...available, onHandUnits: 0 }],
  };

  it('narrows all three lists by the search term and location in the URL', async () => {
    render(
      await PharmacyInventoryPage({
        searchParams: Promise.resolve({ branch: branch.id, q: ' para ', loc: 'loc-1', page: '3' }),
      })
    );
    const lists = mocks.lotPage.mock.calls.map(([input]) => input).slice(0, 3);
    expect(lists).toEqual([
      { branchId: branch.id, status: 'sellable', page: 3, search: 'para', locationId: 'loc-1' },
      { branchId: branch.id, status: 'expired', page: 1, search: 'para', locationId: 'loc-1' },
      { branchId: branch.id, status: 'held', page: 1, search: 'para', locationId: 'loc-1' },
    ]);
    expect(screen.getByRole('search')).toBeVisible();
    expect(screen.getByLabelText('Search lots')).toHaveValue('para');
  });

  it('says nothing matches, not that the lots expired, when a search finds no sellable lot', async () => {
    lots.mockResolvedValue([]);
    render(
      await PharmacyInventoryPage({
        searchParams: Promise.resolve({ branch: branch.id, q: 'zzz' }),
      })
    );
    expect(screen.getByText(/No sellable lots match this search/)).toBeVisible();
    expect(screen.queryByText(/every available lot has expired/)).not.toBeInTheDocument();
  });

  it('keeps the search in the pager links', async () => {
    lots.mockResolvedValue(Array.from({ length: 60 }, (_, i) => ({ ...lot, id: `lot-${i}` })));
    render(
      await PharmacyInventoryPage({
        searchParams: Promise.resolve({ branch: branch.id, q: 'med' }),
      })
    );
    expect(screen.getByRole('link', { name: 'Next' })).toHaveAttribute(
      'href',
      `/pharmacy/inventory?branch=${branch.id}&q=med&page=2`
    );
  });

  it('offers a batch with no stock to the recall picker, as before paging', async () => {
    lots.mockResolvedValue([lot, zeroStock]);
    await show();
    expect(
      screen.getByRole('option', { hidden: true, name: 'Medicine A · batch B-ZERO' })
    ).toHaveValue('batch-zero');
    // The stock pickers offer only lots that hold stock.
    expect(
      screen.queryByRole('option', { hidden: true, name: /B-ZERO · Rack/ })
    ).not.toBeInTheDocument();
  });
});

describe('QA pack 08 inventory screen', () => {
  const stockCard = (title: string) =>
    within(
      screen
        .getByRole('heading', { name: title })
        .closest('[data-slot="section-card"]')! as HTMLElement
    );
  const stat = (name: string) =>
    within(screen.getByText(name).closest('[data-slot="stat"]')! as HTMLElement);
  const refusalOf = () =>
    new URL(String(mocks.redirect.mock.calls[0]?.[0]), 'http://localhost').searchParams.get(
      'notice'
    );

  it('08.01 counts units on a recalled batch as held, in red, and not as available', async () => {
    lots.mockResolvedValue([{ ...lot, batch: { ...lot.batch, state: 'RECALLED' } }]);
    await show();
    expect(stat('Available units').getByText('0')).toBeVisible();
    expect(stat('Held units').getByText('34')).toBeVisible();
    const pill = stat('Held units').getByText('34 units recalled');
    expect(pill.className).toMatch(/text-destructive/);
  });

  it('08.01 leaves the held line plain when nothing is recalled', async () => {
    await show();
    expect(stat('Available units').getByText('34')).toBeVisible();
    expect(stat('Held units').getByText('Set aside, damaged, or in transit')).toBeVisible();
  });

  describe('08.03 and 08.04 forms the role can never use', () => {
    beforeEach(() => {
      // Safety only: can reach the page, cannot manage stock.
      mocks.can.mockImplementation(
        async (_s: unknown, action: string) => action === 'pharmacy:safety'
      );
    });

    it('shows one plain line instead of the write-off, count and transfer forms', async () => {
      await show();
      const line = 'You don’t have inventory access — ask an owner.';
      expect(stockCard('Stock corrections and write-offs').getByText(line)).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Record write-off' })).not.toBeInTheDocument();
      expect(stockCard('Stock count').getByText(line)).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Save stock count' })).not.toBeInTheDocument();
      expect(stockCard('Stock transfers between branches').getByText(line)).toBeVisible();
      expect(
        screen.queryByRole('button', { name: 'Set aside stock for transfer' })
      ).not.toBeInTheDocument();
    });

    it('keeps the recall form for safety staff', async () => {
      await show();
      expect(screen.getByRole('button', { name: 'Issue recall and block stock' })).toBeVisible();
    });
  });

  it('08.04 hides the recall form from someone without safety permission', async () => {
    mocks.can.mockImplementation(
      async (_s: unknown, action: string) => action === 'pharmacy:inventory'
    );
    await show();
    expect(
      screen.getByText('Only someone with safety permission can issue a recall. Ask an owner.')
    ).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Issue recall and block stock' })
    ).not.toBeInTheDocument();
  });

  describe('08.04 refusals have their own sentence', () => {
    it('says a second person must approve a count the same person started', async () => {
      const { TRPCError } = await import('@trpc/server');
      const { PharmacyInventoryError } = await import('@/lib/pharmacy/inventory');
      ctx.db.pharmacyInventoryCount.findMany.mockResolvedValue([
        {
          id: 'count-own',
          status: 'AWAITING_COAUTH',
          createdById: 'user',
          createdAt: new Date('2026-11-15'),
          varianceReason: null,
          lines: [countLine({ varianceUnits: -9 })],
        },
      ]);
      mocks.approveCount.mockRejectedValue(
        new TRPCError({
          code: 'BAD_REQUEST',
          message: 'COAUTH_REQUIRED',
          cause: new PharmacyInventoryError('COAUTH_REQUIRED'),
        })
      );
      await show();
      const form = screen
        .getByRole('button', { name: 'Give the second approval' })
        .closest('form')!;
      fireEvent.change(within(form).getByLabelText('Reason for the difference'), {
        target: { value: 'Breakage' },
      });
      fireEvent.submit(form);
      await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
      expect(refusalOf()).toBe(
        'A second person has to approve this count because you started it. Ask a colleague to approve it.'
      );
    });

    it('says transfers are switched off', async () => {
      const { TRPCError } = await import('@trpc/server');
      const allocate = vi
        .fn()
        .mockRejectedValue(
          new TRPCError({ code: 'FORBIDDEN', message: 'BRANCH_TRANSFERS_DISABLED' })
        );
      mocks.caller.mockReturnValue({
        ...mocks.caller(),
        allocateTransfer: allocate,
      });
      ctx.db.pharmacyStockLocation.findMany.mockResolvedValue([
        location,
        { ...location, id: 'far', branchId: 'branch-far', name: 'Far shelf' },
      ]);
      ctx.db.pharmacyBranch.findMany.mockResolvedValue([
        branch,
        { id: 'branch-far', name: 'Far', city: 'Lahore' },
      ]);
      await show();
      const form = screen
        .getByRole('button', { name: 'Set aside stock for transfer' })
        .closest('form')!;
      fireEvent.change(within(form).getByLabelText('Units'), { target: { value: '2' } });
      fireEvent.submit(form);
      await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
      expect(refusalOf()).toBe(
        'Branch transfers are switched off. Ask an owner to switch them on.'
      );
    });

    it('says only safety staff can issue a recall', async () => {
      const { TRPCError } = await import('@trpc/server');
      mocks.caller.mockReturnValue({
        ...mocks.caller(),
        createRecall: vi.fn().mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' })),
      });
      await show();
      fireEvent.submit(
        screen.getByRole('button', { name: 'Issue recall and block stock' }).closest('form')!
      );
      await waitFor(() => expect(mocks.redirect).toHaveBeenCalled());
      expect(refusalOf()).toBe(
        'Only someone with safety permission can issue a recall. Ask an owner.'
      );
    });
  });

  it('08.05 shows medicine, batch, shelf, who counted, expected, counted and a signed variance', async () => {
    ctx.db.user.findMany.mockResolvedValue([{ id: 'counter-1', name: 'Ayesha Karim' }]);
    ctx.db.pharmacyInventoryCount.findMany.mockResolvedValue([
      {
        id: 'count-9',
        status: 'OPEN',
        createdById: 'counter-1',
        createdAt: new Date('2026-11-15'),
        varianceReason: null,
        lines: [
          countLine({ id: 'l1', expectedUnits: 34, countedUnits: 32, varianceUnits: -2 }),
          countLine({ id: 'l2', expectedUnits: 10, countedUnits: 13, varianceUnits: 3 }),
          countLine({ id: 'l3', expectedUnits: 5, countedUnits: 5, varianceUnits: 0 }),
        ],
      },
    ]);
    await show();
    const card = stockCard('Stock count');
    expect(card.getByText(/counted by Ayesha Karim/)).toBeVisible();
    const rows = card.getAllByRole('listitem').map((row) => row.textContent);
    expect(rows[0]).toBe(
      'Medicine A · batch B-100 · Rack · expected 34 · counted 32 · difference −2'
    );
    expect(rows[1]).toContain('expected 10 · counted 13 · difference +3');
    expect(rows[2]).toContain('expected 5 · counted 5 · difference 0');
  });

  describe('08.06 branch transfers switch', () => {
    const twoBranches = () => {
      ctx.db.pharmacyStockLocation.findMany.mockResolvedValue([
        location,
        { ...location, id: 'far', branchId: 'branch-far', name: 'Far shelf' },
      ]);
    };

    it('shows the switched-off notice instead of the form when transfers are off', async () => {
      twoBranches();
      ctx.db.organization.findFirst.mockResolvedValue({
        requireApprovalAuthenticator: false,
        pharmacyBranchTransfersEnabled: false,
      });
      await show();
      const card = stockCard('Stock transfers between branches');
      expect(
        card.getByText(
          'Branch transfers are switched off. Stock already in transit can still be received.'
        )
      ).toBeVisible();
      expect(
        card.queryByRole('button', { name: 'Set aside stock for transfer' })
      ).not.toBeInTheDocument();
    });

    it('shows the form when the owner has switched transfers on', async () => {
      twoBranches();
      await show();
      expect(screen.getByRole('button', { name: 'Set aside stock for transfer' })).toBeVisible();
    });
  });

  it('08.07 lets the near-expiry grid shrink on a phone', async () => {
    await show();
    const grid = stockCard('Near-expiry and return windows')
      .getByText('Act on expiring stock')
      .closest('[data-slot="section-card"]')!
      .querySelector('.sm\\:grid-cols-2');
    expect(grid).toHaveClass('min-w-0');
  });

  it('08.08 gives the count, write-off and transfer inputs a 44 px height', async () => {
    mocks.witnessOptions.mockResolvedValueOnce({ soloSelfWitness: true, witnesses: [] });
    await show();
    const count = stockCard('Stock count');
    for (const name of [
      'Difference allowed (units)',
      'Counted sealed packs',
      'Counted loose units',
    ])
      expect(count.getByLabelText(name)).toHaveClass('min-h-11');
    const writeOff = stockCard('Stock corrections and write-offs');
    for (const name of ['Units', 'Proof of disposal', 'Reason'])
      expect(writeOff.getByLabelText(name)).toHaveClass('min-h-11');
    expect(stockCard('Locations').getByLabelText('Name')).toHaveClass('min-h-11');
  });

  it('08.09 prints a date in the workspace zone, so work at 02:00 PKT shows today', async () => {
    ctx.organization = { ...ctx.organization, timezone: 'Asia/Karachi' } as typeof ctx.organization;
    // 2026-12-08 02:00 in Karachi is 21:00 UTC on the 7th.
    ctx.db.pharmacyInventoryCount.findMany.mockResolvedValue([
      {
        id: 'count-late',
        status: 'OPEN',
        createdById: 'user',
        createdAt: new Date('2026-12-07T21:00:00.000Z'),
        varianceReason: null,
        lines: [countLine()],
      },
    ]);
    await show();
    expect(stockCard('Stock count').getByText(/08-Dec-2026/)).toBeVisible();
    expect(stockCard('Stock count').queryByText(/07-Dec-2026/)).not.toBeInTheDocument();
  });
});
