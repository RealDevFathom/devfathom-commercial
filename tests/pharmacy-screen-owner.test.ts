// @vitest-environment node
import { canceledRoutePrefetch } from './e2e/screens/route-prefetch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screenOrigin, screenOwner } from './e2e/screens/screen-owner';
import { PHARMACY_E2E } from './e2e/pharmacy-counter-fixture';

const mock = vi.hoisted(() => ({ connect: vi.fn(), query: vi.fn(), end: vi.fn() }));
vi.mock('pg', () => ({
  default: {
    Client: class {
      connect = mock.connect;
      query = mock.query;
      end = mock.end;
    },
  },
}));

const app = 'http://127.0.0.1:4331';
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('PHARMACY_E2E', '1');
  vi.stubEnv('STAGING_DEMO_SEED', undefined);
  vi.stubEnv('DATABASE_URL', undefined);
  vi.stubEnv('TEST_DATABASE_URL', undefined);
  vi.stubEnv('PHARMACY_E2E_DATABASE_URL', 'postgresql://127.0.0.1:54433/pharmacy_test');
  mock.query.mockResolvedValue({ rowCount: 1, rows: [{}] });
});
afterEach(() => vi.unstubAllEnvs());

describe('disposable pharmacy screen fixtures', () => {
  it('uses the seeded tenant host without changing the local app port', () => {
    expect(screenOrigin(app, true)).toBe('http://pharmacy-counter-e2e.localhost:4331');
    expect(screenOrigin(app)).toBe(app);
    expect(() => screenOrigin('https://unrelated.invalid', true)).toThrow('local browser');
  });
  it.each([
    'postgresql://unrelated.invalid:54433/pharmacy_test',
    'postgresql://127.0.0.1:54433/pharmacy_test?host=other.invalid',
  ])('rejects nonlocal or overridden targets before connecting', async (url) => {
    vi.stubEnv('PHARMACY_E2E_DATABASE_URL', url);
    await expect(screenOwner('s18', []).setup(app)).rejects.toThrow('loopback');
    expect(mock.connect).not.toHaveBeenCalled();
  });
  it('refuses a privileged runtime before making fixture changes', async () => {
    mock.query.mockResolvedValueOnce({ rows: [] });
    await expect(screenOwner('s8', 'template').setup(app)).rejects.toThrow('restricted');
    expect(mock.query).toHaveBeenCalledTimes(1);
    expect(mock.end).toHaveBeenCalledOnce();
  });
  it('keeps actor and grant cleanup scoped to one matrix and preserves the seed administrator', async () => {
    const owner = screenOwner('s8', 'template');
    await owner.setup(app);
    const queries = mock.query.mock.calls;
    const grants = queries.find(([statement]) => statement.includes('unnest('))![1];
    expect(grants[1]).toContain('pharmacy:safety');
    expect(grants[2]).not.toBe(PHARMACY_E2E.adminId);
    expect(queries.some(([statement]) => statement.includes('UPDATE organization_roles'))).toBe(
      false
    );
    await owner.teardown();
    const cleanup = queries.filter(([statement]) => statement.startsWith('DELETE'));
    expect(cleanup.map(([, params]) => params)).toEqual([
      [PHARMACY_E2E.organizationId, grants[0]],
      [grants[2], PHARMACY_E2E.organizationId],
      [PHARMACY_E2E.organizationId, 'role_pharmacy_s8'],
    ]);
    expect(mock.end).toHaveBeenCalledTimes(2);
  });
});

describe('production screen network checks', () => {
  const page = app + '/pharmacy/inventory';
  const prefetch = {
    method: () => 'GET',
    resourceType: () => 'fetch',
    url: () => app + '/dashboard?_rsc=segment',
    failure: () => ({ errorText: 'net::ERR_ABORTED' }),
    headers: () => ({ rsc: '1', 'next-router-prefetch': '1' }),
  };
  it('recognizes only canceled speculative reads of another local route', () => {
    expect(canceledRoutePrefetch(page, prefetch)).toBe(true);
  });
  it('recognizes a distinct print view but keeps the current filter query', () => {
    const board = app + '/pharmacy/inventory/expiry?branch=b&within=90';
    expect(
      canceledRoutePrefetch(board, { ...prefetch, url: () => board + '&view=print&_rsc=segment' })
    ).toBe(true);
    expect(
      canceledRoutePrefetch(board, {
        ...prefetch,
        url: () => app + '/pharmacy/inventory/expiry?within=90&branch=b&_rsc=segment',
      })
    ).toBe(false);
  });
  it.each([
    ['document navigation', { resourceType: () => 'document' }],
    ['current screen', { url: (): string => page + '?_rsc=segment' }],
    ['data request', { url: () => app + '/api/trpc/pharmacySales.refundAccess?_rsc=segment' }],
    ['required route read', { headers: () => ({ rsc: '1' }) }],
    ['missing RSC marker', { url: () => app + '/dashboard' }],
    ['form submission', { method: () => 'POST' }],
    ['another origin', { url: (): string => 'https://example.invalid/dashboard?_rsc=segment' }],
    ['network error', { failure: (): { errorText: string } => ({ errorText: 'net::ERR_FAILED' }) }],
    ['access denied', { failure: () => ({ errorText: 'net::ERR_ACCESS_DENIED' }) }],
    ['HTTP response', { failure: (): null => null }],
  ] as const)('keeps %s visible to the screen assertions', (_, change) => {
    expect(canceledRoutePrefetch(page, { ...prefetch, ...change })).toBe(false);
  });
});
