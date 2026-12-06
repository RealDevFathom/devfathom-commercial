import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
  const member = {
    role: 'ADMIN',
    status: 'ACTIVE',
    title: 'Manager',
    department: 'TEAM',
    organizationRoleId: null,
  };
  return {
    updateMember: vi.fn(),
    session: {
      data: { user: { id: 'self', role: 'ADMIN', organizationId: 'example' } },
      status: 'authenticated',
    },
    overview: {
      organization: {
        id: 'example',
        displayName: 'Example workspace',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        deploymentMode: 'SHARED',
        departments: [{ id: 'team', key: 'TEAM', name: 'Team' }],
        roles: [],
        domains: [],
        identityConnections: [],
        scimTokens: [],
        users: [
          { ...member, id: 'self', name: 'Alex Example', email: 'alex@example.test' },
          {
            ...member,
            role: 'EMPLOYEE',
            id: 'other',
            name: 'Sam Example',
            email: 'sam@example.test',
          },
        ],
      },
      pharmacyBranches: [],
      entitlements: { modules: [], activeSeats: 2, seatLimit: 10 },
    },
  };
});
vi.mock('next-auth/react', () => ({ useSession: () => fixture.session }));
vi.mock('../team/team-content', () => ({ AddMemberModal: () => null }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({}),
    approvalAuthenticator: { mode: { useQuery: () => ({ data: { required: false } }) } },
    organizationAdmin: new Proxy(
      {},
      {
        get: (_, name) => ({
          useQuery: () => ({ data: name === 'overview' ? fixture.overview : undefined }),
          useMutation: () => ({ mutate: name === 'updateMember' ? fixture.updateMember : vi.fn() }),
        }),
      }
    ),
  },
}));

import { OrganizationAdminContent } from './organization-admin-content';

function row(name: string) {
  return within(screen.getByText(name).closest('details')!);
}

afterEach(() => {
  cleanup();
  fixture.updateMember.mockClear();
});

describe('organization administration self-account controls', () => {
  it('hides the refused pharmacy self-access and password actions and keeps staff actions', () => {
    fixture.overview.organization.vertical = 'PHARMACY';
    render(<OrganizationAdminContent />);
    const own = row('Alex Example');
    expect(own.queryByText('Reset password')).toBeNull();
    expect(own.queryByText('Update access')).toBeNull();
    expect(own.queryByText('Custom role')).toBeNull();
    const details = own.getByText('Update details').closest('form')!;
    fireEvent.change(within(details).getByLabelText('Title'), {
      target: { value: 'Shift manager' },
    });
    fireEvent.submit(details);
    expect(fixture.updateMember).toHaveBeenCalledWith(
      {
        id: 'self',
        role: 'ADMIN',
        status: 'ACTIVE',
        organizationRoleId: null,
        department: 'TEAM',
        title: 'Shift manager',
      },
      { onError: expect.any(Function) }
    );
    expect(row('Sam Example').getByText('Reset password')).toBeInTheDocument();
    expect(row('Sam Example').getByText('Update access')).toBeInTheDocument();
  });

  it('keeps ordinary agency profile edits and omits refused self transitions', () => {
    fixture.overview.organization.vertical = 'AGENCY';
    render(<OrganizationAdminContent />);
    const own = row('Alex Example');
    expect(own.queryByText('Reset password')).toBeNull();
    expect(own.getByText('Update access')).toBeInTheDocument();
    const form = own.getByText('Update access').closest('form')!;
    expect(form.querySelector('select[name="status"] option[value="INACTIVE"]')).toBeNull();
    expect(form.querySelector('select[name="role"] option[value="EMPLOYEE"]')).toBeNull();
    expect(form.querySelector('input[name="title"]')).toBeEnabled();
  });
  it('keeps allowed agency transitions when another active administrator remains', () => {
    fixture.overview.organization.vertical = 'AGENCY';
    const colleague = fixture.overview.organization.users[1]!;
    const role = colleague.role;
    colleague.role = 'ADMIN';
    try {
      render(<OrganizationAdminContent />);
      const form = row('Alex Example').getByText('Update access').closest('form')!;
      expect(form.querySelector('select[name="status"] option[value="INACTIVE"]')).toBeNull();
      expect(
        form.querySelector('select[name="status"] option[value="ON_LEAVE"]')
      ).toBeInTheDocument();
      expect(form.querySelector('select[name="role"] option[value="HR"]')).toBeInTheDocument();
    } finally {
      colleague.role = role;
    }
  });
});
