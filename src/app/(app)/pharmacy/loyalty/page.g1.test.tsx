import { cleanup, render, screen } from '@testing-library/react';
import { TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTRPCContext } from '@/server/trpc';
import LoyaltyPage from './page';

const caller = vi.hoisted(() => ({
  branches: vi.fn(),
  managerAssignment: vi.fn(),
  customers: vi.fn(),
  earnRate: vi.fn(),
  liability: vi.fn(),
  redemptions: vi.fn(),
  history: vi.fn(),
  card: vi.fn(),
}));

vi.mock('@/server/trpc', () => ({ createTRPCContext: vi.fn() }));
vi.mock('./loyalty-router', () => ({ pharmacyLoyaltyRouter: { createCaller: () => caller } }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ replace: vi.fn() }),
}));

const branchId = 'g1-branch';
const customerId = 'g1-member';
const organizationId = 'g1-pharmacy';
const settingsNotice = 'Only the owner or an administrator can change loyalty settings.';
const deactivatedNotice = 'This member is deactivated.';

function signIn(role: 'ADMIN' | 'EMPLOYEE') {
  vi.mocked(createTRPCContext).mockResolvedValue({
    db: { pharmacyBranchAssignment: { findFirst: caller.managerAssignment } },
    session: { user: { id: 'g1-user', role, organizationId } },
    organization: { id: organizationId },
    entitlements: { organizationId, enabledModules: ['pharmacy-crm'] },
  } as unknown as Awaited<ReturnType<typeof createTRPCContext>>);
}

beforeEach(() => {
  vi.resetAllMocks();
  signIn('ADMIN');
  caller.branches.mockResolvedValue([{ id: branchId, name: 'G1 Test Branch' }]);
  caller.customers.mockResolvedValue({ customers: [], hasMore: false });
  caller.earnRate.mockResolvedValue({ current: null, versions: [] });
  caller.liability.mockResolvedValue({
    pointValueMinor: 100,
    points: 0,
    customers: 0,
    liabilityMinor: 0,
    branches: [],
  });
  caller.redemptions.mockResolvedValue({ redemptions: [], page: 1, pageCount: 1 });
  caller.history.mockResolvedValue({
    customer: {
      id: customerId,
      displayName: 'G1 Test Member',
      preferredLanguage: 'en',
      loyaltyActive: false,
    },
    pointsBalance: 0,
    total: 0,
    reconciliation: [],
    entries: [],
    page: 1,
    pageCount: 1,
  });
  caller.card.mockResolvedValue(null);
});

afterEach(cleanup);

async function show() {
  render(await LoyaltyPage({ searchParams: Promise.resolve({ branchId, customerId }) }));
}

describe('G1 loyalty administration and deactivated members', () => {
  it('shows a branch manager one notice and no administration actions after the admin read is refused', async () => {
    signIn('EMPLOYEE');
    caller.managerAssignment.mockResolvedValue({ id: 'g1-assignment' });
    caller.branches.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
    await show();

    expect(caller.managerAssignment).toHaveBeenCalledWith({
      where: {
        organizationId,
        userId: 'g1-user',
        active: true,
        branch: { organizationId, active: true },
        user: {
          organizationId,
          status: { in: ['ACTIVE', 'ON_LEAVE'] },
          organizationRole: { organizationId, isSystem: true, key: 'manager' },
        },
      },
      select: { id: true },
    });
    expect(screen.getByRole('alert')).toHaveTextContent('ask the owner');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.queryByRole('link', { name: 'Manage prepaid tiers' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: 'Prepaid balance and ledger' })
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save earning rate' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Save reminder language' })
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Issue card' })).not.toBeInTheDocument();
    expect(caller.customers).not.toHaveBeenCalled();
    expect(caller.earnRate).not.toHaveBeenCalled();
    expect(caller.history).not.toHaveBeenCalled();
  });

  it('gives other staff a plain refusal without loading loyalty data', async () => {
    signIn('EMPLOYEE');
    caller.managerAssignment.mockResolvedValue(null);
    caller.branches.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
    await show();

    expect(screen.getByRole('alert')).toHaveTextContent(
      'You do not have access to Loyalty settings. To get it, ask the owner.'
    );
    expect(screen.queryByRole('link', { name: /retry/i })).not.toBeInTheDocument();
    expect(caller.customers).not.toHaveBeenCalled();
    expect(caller.history).not.toHaveBeenCalled();
  });

  it('hides card issuance for a deactivated member and keeps the administration and re-enrolment actions', async () => {
    await show();

    expect(screen.getByText(/^Owners and administrators\. Re-enrolling/)).toBeInTheDocument();
    expect(screen.getByText(deactivatedNotice)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Issue card' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Re-enrol member' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save earning rate' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Manage prepaid tiers' })).toBeInTheDocument();
    expect(screen.queryByText(settingsNotice)).not.toBeInTheDocument();
  });

  it('lets an administrator revoke an existing card for a deactivated member without offering a replacement', async () => {
    caller.card.mockResolvedValue({ issuedAt: new Date('2026-11-01T09:00:00Z') });
    await show();

    expect(screen.getByText(deactivatedNotice)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Replace card' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revoke without replacing' })).toBeInTheDocument();
  });
});
