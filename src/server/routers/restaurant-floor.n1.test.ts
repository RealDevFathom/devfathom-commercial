import { TRPCError } from '@trpc/server';
import { describe, expect, it, vi } from 'vitest';
import type { TRPCContext } from '../trpc';
import { restaurantFloorRouter } from './restaurant-floor';
import { requireRestaurantBranchScope } from '../restaurant-branch-scope';

vi.mock('../restaurant-branch-scope', () => ({ requireRestaurantBranchScope: vi.fn() }));
vi.mock('@/lib/abac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/abac')>()),
  can: vi.fn(async () => true),
}));
vi.mock('@/lib/entitlements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements')>()),
  hasModule: vi.fn(() => true),
}));
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  isAuditExcludedPath: vi.fn(() => true),
}));
const branchId = 'fixture-branch';
const id = 'fixture-record';
const expectedUpdatedAt = new Date('2026-12-01T00:00:00Z');
const assignment = { sectionId: id, staffProfileId: 'staff', businessDate: '2026-12-01' };
const row = { branchId };
const delegate = (value: unknown) => ({ findUnique: vi.fn(async () => value) });
function caller() {
  return restaurantFloorRouter.createCaller({
    session: {
      expires: 'later',
      user: { id: 'fixture-user', status: 'ACTIVE', role: 'EMPLOYEE', department: 'OPERATIONS' },
    },
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
    support: null,
    entitlements: { enabledModules: ['restaurant-pos'], organizationId: 'fixture-org' },
    db: {
      restaurantFloor: delegate(row),
      restaurantServerSection: delegate(row),
      restaurantKitchenStation: delegate(row),
      restaurantTable: delegate({ floor: row }),
      restaurantStationRoutingRule: delegate({ station: row }),
    },
  } as unknown as TRPCContext);
}
type Caller = ReturnType<typeof caller>;
const cases: Record<Exclude<keyof Caller, 'access'>, (c: Caller) => Promise<unknown>> = {
  listFloors: (c) => c.listFloors({ branchId }),
  createFloor: (c) => c.createFloor({ branchId, name: 'Floor' }),
  updateFloor: (c) => c.updateFloor({ id, expectedUpdatedAt }),
  deleteFloor: (c) => c.deleteFloor({ id, expectedUpdatedAt }),
  createTable: (c) => c.createTable({ floorId: id, code: 'A', capacity: 2 }),
  updateTable: (c) => c.updateTable({ id, expectedUpdatedAt }),
  deleteTable: (c) => c.deleteTable({ id, expectedUpdatedAt }),
  listSections: (c) => c.listSections({ branchId, businessDate: assignment.businessDate }),
  createSection: (c) => c.createSection({ branchId, name: 'Section' }),
  updateSection: (c) => c.updateSection({ id, expectedUpdatedAt }),
  deleteSection: (c) => c.deleteSection({ id, expectedUpdatedAt }),
  setSectionTables: (c) => c.setSectionTables({ sectionId: id, tableIds: [], expectedUpdatedAt }),
  assignServer: (c) => c.assignServer(assignment),
  unassignServer: (c) => c.unassignServer(assignment),
  listStations: (c) => c.listStations({ branchId }),
  createStation: (c) => c.createStation({ branchId, name: 'Station' }),
  updateStation: (c) => c.updateStation({ id }),
  setDefaultStation: (c) => c.setDefaultStation({ id }),
  deleteStation: (c) => c.deleteStation({ id }),
  createRoutingRule: (c) => c.createRoutingRule({ stationId: id, course: 1 }),
  updateRoutingRule: (c) => c.updateRoutingRule({ id, priority: 2 }),
  deleteRoutingRule: (c) => c.deleteRoutingRule({ id }),
};
describe('N1 floor branch admission', () => {
  it.each(Object.entries(cases))(
    '%s conceals refused and missing branches',
    async (_procedure, invoke) => {
      for (const code of ['FORBIDDEN', 'BAD_REQUEST'] as const) {
        vi.mocked(requireRestaurantBranchScope)
          .mockClear()
          .mockRejectedValueOnce(new TRPCError({ code }));
        await expect(invoke(caller())).rejects.toMatchObject({
          code: 'NOT_FOUND',
          message: 'Record not found.',
        });
        expect(requireRestaurantBranchScope).toHaveBeenCalledWith(expect.anything(), branchId);
      }
    }
  );
});
