import { cleanup, render, screen } from '@testing-library/react';
import { TRPCError } from '@trpc/server';
import { afterEach, expect, it, vi } from 'vitest';
import PharmacyCounterComputersPage from './page';

const mocks = vi.hoisted(() => ({
  createTRPCContext: vi.fn(),
  assertAdminQueryAccess: vi.fn(),
  console: vi.fn<(props: Record<string, unknown>) => null>(() => null),
}));

vi.mock('@/server/trpc', () => ({
  createTRPCContext: mocks.createTRPCContext,
  assertAdminQueryAccess: mocks.assertAdminQueryAccess,
}));
vi.mock('@/components/pharmacy/counter-computers', () => ({
  PharmacyCounterComputersConsole: mocks.console,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function setup(role: 'ADMIN' | 'EMPLOYEE' | null, supportSource?: 'session' | 'context') {
  const isSupportSession = supportSource === 'session';
  const ctx = {
    support:
      supportSource === 'context' ? { supportSessionId: 'support', platformUserId: 'staff' } : null,
    session: role ? { user: { id: 'actor', role, isSupportSession } } : null,
    entitlements: { organizationId: 'synthetic' },
  };
  mocks.createTRPCContext.mockResolvedValue(ctx);
  render(await PharmacyCounterComputersPage());
  return ctx;
}

function expectAccess(canManage: boolean, canReadHistory: boolean, cardMachine: boolean) {
  expect(mocks.console.mock.calls[0]?.[0]).toEqual({
    organizationId: 'synthetic',
    canManage,
    canReadHistory,
  });
  const link = screen.queryByRole('link', { name: 'Connect card machine' });
  if (cardMachine) expect(link).toHaveAttribute('href', '/pharmacy/settings/counters/card-machine');
  else expect(link).toBeNull();
}

it('offers an authorised employee manager only receipt history', async () => {
  const ctx = await setup('EMPLOYEE');
  expect(mocks.assertAdminQueryAccess).toHaveBeenCalledWith(ctx, 'pharmacyOffline.refusedReceipts');
  expectAccess(false, true, false);
  expect(screen.getByText(/review refused and rejected offline receipts/i)).toBeInTheDocument();
  expect(screen.queryByText(/enrol the computers/i)).toBeNull();
});

it('hides history when the employee lacks query access', async () => {
  mocks.assertAdminQueryAccess.mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
  await setup('EMPLOYEE');
  expectAccess(false, false, false);
});

it('skips the history check without a session', async () => {
  await setup(null);
  expect(mocks.assertAdminQueryAccess).not.toHaveBeenCalled();
  expectAccess(false, false, false);
});

it('excludes support sessions from receipt history and card machines', async () => {
  await setup('ADMIN', 'session');
  expect(mocks.assertAdminQueryAccess).not.toHaveBeenCalled();
  expectAccess(true, false, false);
});

it('skips history when only the context identifies the support session', async () => {
  await setup('EMPLOYEE', 'context');
  expect(mocks.assertAdminQueryAccess).not.toHaveBeenCalled();
  expectAccess(false, false, false);
});

it('preserves administrator controls when the history module check fails', async () => {
  mocks.assertAdminQueryAccess.mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
  await setup('ADMIN');
  expectAccess(true, false, true);
});

it('offers history alongside existing controls to an authorised administrator', async () => {
  await setup('ADMIN');
  expectAccess(true, true, true);
});
