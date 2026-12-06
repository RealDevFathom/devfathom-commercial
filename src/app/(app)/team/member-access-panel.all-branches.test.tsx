import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PHARMACY_SUB_ROLES, pharmacySubRoleGroups } from '@/lib/abac/pharmacy-sub-roles';
import { PHARMACY_WEIGHTY_SUB_ROLES } from '@/lib/abac/pharmacy-sub-role-weight';

const state = vi.hoisted(() => ({
  query: vi.fn(),
  setSubRole: vi.fn(),
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    approvalAuthenticator: { mode: { useQuery: () => ({ data: { required: false } }) } },
    useUtils: () => ({
      organizationAdmin: { memberAccess: { invalidate: async () => undefined } },
    }),
    organizationAdmin: {
      memberAccess: { useQuery: state.query },
      setMemberSubRole: {
        useMutation: () => ({ mutateAsync: state.setSubRole, isPending: false }),
      },
      applyMemberRoleTemplate: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
    },
  },
}));
import { MEMBER_ACCESS_OWNER_ALL_BRANCHES_NOTE, MemberAccessPanel } from './member-access-panel';

const HELPER = 'Can work at every branch, like the owner. Only the owner can give or remove this.';
const ALL_KEYS = PHARMACY_SUB_ROLES.map((subRole) => subRole.key);

function loaded(ticking: { viewerIsOwner: boolean; targetIsOwner: boolean }) {
  state.query.mockReturnValue({
    data: {
      member: {
        id: 'u_1',
        name: 'Ayesha',
        status: 'ACTIVE',
        roleName: 'Cashier',
        customRole: false,
        exceptionCount: 0,
        administrator: null,
      },
      groups: pharmacySubRoleGroups(new Set(['pharmacy:counter'])),
      ticking: {
        editing: { allowed: true, reason: null },
        viewerHolds: ticking.viewerIsOwner ? ALL_KEYS : ['take-payment'],
        personal: {},
        roleKey: 'cashier',
        startingRoles: [],
        weighty: PHARMACY_WEIGHTY_SUB_ROLES,
        ...ticking,
      },
    },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  });
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe('OW1: the All branches box on the team screen', () => {
  it('shows the owner an usable box with the helper text, behind the PIN confirmation', () => {
    loaded({ viewerIsOwner: true, targetIsOwner: false });
    render(<MemberAccessPanel userId="u_1" />);
    const box = screen.getByRole('checkbox', { name: /All branches/ });
    expect(box).not.toHaveAttribute('aria-disabled', 'true');
    expect(box).not.toBeChecked();
    expect(screen.getByText(HELPER)).toBeVisible();
    fireEvent.click(box);
    expect(screen.getByRole('form', { name: 'Give All branches?' })).toBeVisible();
    expect(state.setSubRole).not.toHaveBeenCalled();
  });

  it('shows everyone else the same box read-only, saying only the owner can change it', () => {
    loaded({ viewerIsOwner: false, targetIsOwner: false });
    render(<MemberAccessPanel userId="u_1" />);
    const box = screen.getByRole('checkbox', { name: /All branches/ });
    expect(box).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(HELPER)).toBeVisible();
    fireEvent.click(box);
    expect(screen.queryByRole('form', { name: 'Give All branches?' })).toBeNull();
    expect(state.setSubRole).not.toHaveBeenCalled();
  });

  it('shows an owner as already working at every branch, fixed for everyone', () => {
    loaded({ viewerIsOwner: true, targetIsOwner: true });
    render(<MemberAccessPanel userId="u_1" />);
    const box = screen.getByRole('checkbox', { name: /All branches/ });
    expect(box).toBeChecked();
    expect(box).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(MEMBER_ACCESS_OWNER_ALL_BRANCHES_NOTE)).toBeVisible();
  });
});
