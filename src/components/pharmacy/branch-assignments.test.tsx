import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { BranchAssignmentsPanel } from './branch-assignments';

const view = {
  mayAssign: true,
  currentUserId: 'owner-1',
  branches: [{ id: 'branch-a', code: 'A', name: 'Counter A' }],
  members: [
    {
      id: 'cashier-1',
      name: 'Amina',
      email: 'amina@example.test',
      roleName: 'Cashier',
    },
  ],
  assignments: [
    {
      id: 'pba-1',
      branchId: 'branch-a',
      userId: 'cashier-1',
      branchName: 'Counter A',
      userName: 'Amina',
    },
  ],
};

describe('branch assignment panel', () => {
  it('assigns the selected member and unassigns an existing row', () => {
    const onAssign = vi.fn();
    const onUnassign = vi.fn();
    render(
      <BranchAssignmentsPanel
        {...view}
        notice={null}
        pending={false}
        onAssign={onAssign}
        onUnassign={onUnassign}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Assign' }));
    expect(onAssign).toHaveBeenCalledWith({ branchId: 'branch-a', userId: 'cashier-1' });
    fireEvent.click(screen.getByRole('button', { name: 'Unassign' }));
    expect(onUnassign).toHaveBeenCalledWith('pba-1');
    expect(screen.getByText('Amina at Counter A')).toBeInTheDocument();
  });

  it('links each person to their actions at that branch in the audit log (DEV-913)', () => {
    render(
      <BranchAssignmentsPanel
        {...view}
        notice={null}
        pending={false}
        onAssign={vi.fn()}
        onUnassign={vi.fn()}
      />
    );
    expect(screen.getByRole('link', { name: "See Amina's actions" })).toHaveAttribute(
      'href',
      '/audit-logs?actorId=cashier-1&branchId=branch-a'
    );
  });

  it('explains an empty workspace and does not assign', () => {
    const onAssign = vi.fn();
    render(
      <BranchAssignmentsPanel
        mayAssign
        currentUserId="owner-1"
        assignments={[]}
        branches={[]}
        members={[]}
        notice={null}
        pending={false}
        onAssign={onAssign}
        onUnassign={vi.fn()}
      />
    );
    expect(screen.getByText('No active pharmacy branch is available.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Assign' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Assign' }));
    expect(onAssign).not.toHaveBeenCalled();
  });

  it('disables Assign and Unassign when the person may not assign (OW4b)', () => {
    const onAssign = vi.fn();
    const onUnassign = vi.fn();
    render(
      <BranchAssignmentsPanel
        {...view}
        mayAssign={false}
        notice={null}
        pending={false}
        onAssign={onAssign}
        onUnassign={onUnassign}
      />
    );
    expect(screen.getByRole('button', { name: 'Assign' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Unassign' })).toBeDisabled();
    expect(screen.getByText(/Only the owner, or someone the owner has given/)).toBeInTheDocument();
  });

  it('never offers the caller as the member to assign (OW4b)', () => {
    render(
      <BranchAssignmentsPanel
        {...view}
        currentUserId="cashier-1"
        notice={null}
        pending={false}
        onAssign={vi.fn()}
        onUnassign={vi.fn()}
      />
    );
    expect(screen.queryByRole('option', { name: /Amina/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Assign' })).toBeDisabled();
  });
});
