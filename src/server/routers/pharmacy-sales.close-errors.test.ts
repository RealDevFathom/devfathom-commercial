import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The close family (`dailyClose`, `closePreview`, `closeDay`) calls the same
// settlement library as the drawer family, which raises typed
// `PharmacySettlementError`s. Without `fail` they reached the client as a 500
// carrying the raw reason; with it they are the same typed refusals the drawer
// procedures give (OPEN_DRAWER is a CONFLICT), and the library's own TRPCErrors
// pass through untouched.
vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(),
}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => false),
  recordTrpcAudit: vi.fn(),
}));

import { computePharmacyClose } from '@/lib/pharmacy/settlement';
import { router, type TRPCContext } from '../trpc';
import { pharmacySalesRouter } from './pharmacy-sales';

const app = router({ pharmacySales: pharmacySalesRouter });
const BRANCH = 'branch-1';
const businessDate = new Date('2026-10-20T00:00:00.000Z');
const openDrawer = {
  id: 'drawer-1',
  deviceId: 'counter-device',
  status: 'OPEN',
  openedAt: new Date('2026-10-20T04:12:00.000Z'),
  openedByActorId: 'actor-1',
  countedCashMinor: null,
  movements: [{ kind: 'OPENING_FLOAT', amountMinor: 500 }],
};
/** The hash the preview computes for one open drawer expecting 500 and nothing sold. */
const previewHash = computePharmacyClose({
  tenders: [],
  sales: [],
  refunds: [],
  drawers: [{ id: openDrawer.id, expectedMinor: 500, countedMinor: 0 }],
}).sourceHash;

function fixture() {
  const db = {
    $transaction: vi.fn(async (callback: (tx: unknown) => unknown): Promise<unknown> =>
      callback(db)
    ),
    $queryRaw: vi.fn().mockResolvedValue([]),
    pharmacyBranch: {
      // `scopeFor`: the branch is an active branch of the organization.
      findMany: vi.fn(async ({ where }: { where: { id?: { in: string[] } } }) =>
        (where.id?.in ?? [BRANCH]).map((id) => ({ id }))
      ),
      // The close read's own branch lookup.
      findFirst: vi.fn().mockResolvedValue({ id: BRANCH, name: 'Main' }),
    },
    // The close read names the workspace's zone.
    organization: { findUnique: vi.fn().mockResolvedValue({ timezone: 'UTC' }) },
    pharmacyDailyClose: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn(),
      update: vi.fn(),
    },
    // DEV-743: no card-terminal payment is open on the day unless a test says so.
    pharmacyCardTerminalAttempt: { count: vi.fn().mockResolvedValue(0) },
    pharmacyProviderRefundAttempt: { count: vi.fn().mockResolvedValue(0) },
    pharmacyDrawerSession: {
      count: vi.fn().mockResolvedValue(0),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([openDrawer]),
      update: vi.fn(),
    },
    pharmacyDrawerMovement: { create: vi.fn() },
    pharmacySale: { findMany: vi.fn().mockResolvedValue([]) },
    pharmacyRefund: { findMany: vi.fn().mockResolvedValue([]) },
    // The close read and cut total the day's tenders by type (Z-report split).
    pharmacyTender: { findMany: vi.fn().mockResolvedValue([]) },
    user: {
      findMany: vi.fn().mockResolvedValue([{ id: 'actor-1', name: 'Ayesha Karim' }]),
      // The owner (role ADMIN with all-capability access) reaches every active branch.
      findFirst: vi.fn().mockResolvedValue({
        status: 'ACTIVE',
        role: 'ADMIN',
        organizationRole: {
          key: 'custom',
          isSystem: false,
          permissions: [{ capability: '*', effect: 'ALLOW' }],
        },
        permissionOverrides: [],
      }),
    },
    pharmacyBranchAssignment: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const caller = app.createCaller({
    db,
    entitlements: { organizationId: 'org-1', enabledModules: ['pharmacy-counter'], modules: [] },
    session: {
      expires: 'later',
      user: { id: 'owner-1', role: 'ADMIN', status: 'ACTIVE', organizationId: 'org-1' },
    },
    organization: { id: 'org-1', vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext).pharmacySales;
  return { db, caller };
}

let f: ReturnType<typeof fixture>;
beforeEach(() => {
  f = fixture();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('pharmacy close family refusals', () => {
  const closeProcedures = ['closePreview', 'closeDay', 'dailyClose'] as const;
  function requestClose(procedure: (typeof closeProcedures)[number], date: Date) {
    const input = { branchId: BRANCH, businessDate: date };
    return procedure === 'closeDay'
      ? f.caller.closeDay({ ...input, sourceHash: 'a'.repeat(64), counts: [], varianceNote: '' })
      : f.caller[procedure](input);
  }

  describe.each(closeProcedures)('%s date validation', (procedure) => {
    it.each(['+010000-01-01', '+010001-01-01', '0000-01-01', '-000001-01-01'])(
      'rejects unsupported year %s before reading or writing a close',
      async (date) => {
        await expect(
          requestClose(procedure, new Date(`${date}T00:00:00.000Z`))
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'INVALID_BUSINESS_DATE',
        });
        expect(f.db.$queryRaw).not.toHaveBeenCalled();
        expect(f.db.pharmacyDailyClose.findFirst).not.toHaveBeenCalled();
        expect(f.db.pharmacyDailyClose.create).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['Asia/Tokyo', '2026-10-21T15:00:00.000Z', '2026-10-23'],
      ['America/Chicago', '2026-10-22T04:59:59.000Z', '2026-10-22'],
      ['UTC', '2026-10-22T00:00:00.000Z', '9999-12-31'],
    ])('refuses a future date in %s', async (timezone, now, date) => {
      vi.useFakeTimers({ now: new Date(now) });
      f.db.organization.findUnique.mockResolvedValue({ timezone });
      await expect(
        requestClose(procedure, new Date(`${date}T00:00:00.000Z`))
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'BUSINESS_DAY_NOT_STARTED',
      });
      expect(f.db.$queryRaw).not.toHaveBeenCalled();
      expect(f.db.pharmacyDailyClose.create).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['Asia/Tokyo', '2026-10-21T15:00:00.000Z', '2026-10-22'],
    ['America/Chicago', '2026-10-22T04:59:59.000Z', '2026-10-21'],
    ['UTC', '2026-10-22T00:00:00.000Z', '2026-10-21'],
    ['PKT', '2026-10-22T00:00:00.000Z', '2026-10-22'],
    ['UTC', '2026-10-22T00:00:00.000Z', '0001-01-01'],
    ['UTC', '2026-10-22T00:00:00.000Z', '0099-12-31'],
  ])('allows today and past dates in %s', async (timezone, now, date) => {
    vi.useFakeTimers({ now: new Date(now) });
    f.db.organization.findUnique.mockResolvedValue({ timezone });
    await expect(
      f.caller.closePreview({ branchId: BRANCH, businessDate: new Date(`${date}T00:00:00.000Z`) })
    ).resolves.toMatchObject({ businessDate: new Date(`${date}T00:00:00.000Z`) });
  });

  it('compares the legacy daily-close input as a date without changing its timestamp', async () => {
    vi.useFakeTimers({ now: new Date('2026-10-22T00:00:00.000Z') });
    f.db.pharmacyDrawerSession.count.mockResolvedValue(1);
    const date = new Date('2026-10-22T23:59:59.000Z');
    await expect(
      f.caller.dailyClose({ branchId: BRANCH, businessDate: date })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'OPEN_DRAWER',
    });
    expect(date.toISOString()).toBe('2026-10-22T23:59:59.000Z');
  });

  it('refuses to close a future business date in the organization timezone', async () => {
    vi.useFakeTimers({ now: new Date('2026-10-22T12:00:00.000Z') });
    f.db.organization.findUnique.mockResolvedValue({ timezone: 'Asia/Karachi' });

    await expect(
      f.caller.closeDay({
        branchId: BRANCH,
        businessDate: new Date('2026-10-23T00:00:00.000Z'),
        sourceHash: 'a'.repeat(64),
        counts: [],
        varianceNote: '',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'BUSINESS_DAY_NOT_STARTED',
    });
    expect(f.db.pharmacyDailyClose.create).not.toHaveBeenCalled();
  });

  it('answers a daily close with a drawer still open as a CONFLICT, writing no close', async () => {
    f.db.pharmacyDrawerSession.count.mockResolvedValue(1);
    await expect(f.caller.dailyClose({ branchId: BRANCH, businessDate })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'OPEN_DRAWER',
    });
    expect(f.db.pharmacyDailyClose.create).not.toHaveBeenCalled();
  });

  it('answers a daily close with a card-terminal payment still open as a CONFLICT, writing no close', async () => {
    f.db.pharmacyCardTerminalAttempt.count.mockResolvedValue(1);
    await expect(f.caller.dailyClose({ branchId: BRANCH, businessDate })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'CARD_TERMINAL_PAYMENT_OPEN',
    });
    expect(f.db.pharmacyDailyClose.create).not.toHaveBeenCalled();
  });

  it('answers a daily close with a provider refund not settled as a CONFLICT, writing no close', async () => {
    f.db.pharmacyProviderRefundAttempt.count.mockResolvedValue(1);
    await expect(f.caller.dailyClose({ branchId: BRANCH, businessDate })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'PROVIDER_REFUND_OPEN',
    });
    expect(f.db.pharmacyDailyClose.create).not.toHaveBeenCalled();
  });

  it('answers a second daily close without a reopen reason as a BAD_REQUEST', async () => {
    f.db.pharmacyDailyClose.findFirst.mockResolvedValue({ id: 'close-1', sequence: 1 });
    await expect(f.caller.dailyClose({ branchId: BRANCH, businessDate })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'REOPEN_REASON_REQUIRED',
    });
    expect(f.db.pharmacyDailyClose.create).not.toHaveBeenCalled();
  });

  it('answers a close-day drawer that is no longer open with the typed reason', async () => {
    await expect(
      f.caller.closeDay({
        branchId: BRANCH,
        businessDate,
        sourceHash: previewHash,
        counts: [{ drawerSessionId: openDrawer.id, countedCashMinor: 500 }],
        varianceNote: '',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'DRAWER_NOT_OPEN' });
    expect(f.db.pharmacyDrawerMovement.create).not.toHaveBeenCalled();
    expect(f.db.pharmacyDailyClose.create).not.toHaveBeenCalled();
  });

  it('keeps the close-day CONFLICT for a day that changed since the preview', async () => {
    await expect(
      f.caller.closeDay({
        branchId: BRANCH,
        businessDate,
        sourceHash: 'b'.repeat(64),
        counts: [{ drawerSessionId: openDrawer.id, countedCashMinor: 500 }],
        varianceNote: '',
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'The day changed. Refresh the preview and recount before closing.',
    });
  });

  it('answers a preview over an unreadable cash movement with the typed reason', async () => {
    f.db.pharmacyDrawerSession.findMany.mockResolvedValue([
      { ...openDrawer, movements: [{ kind: 'PAID_IN', amountMinor: 0 }] },
    ]);
    await expect(f.caller.closePreview({ branchId: BRANCH, businessDate })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'INVALID_AMOUNT',
    });
  });
});
