import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import PharmacyPrinterSettingsPage from '@/app/(app)/pharmacy/settings/printers/page';
import { DEFAULT_RECEIPT_LAYOUT } from '@/lib/receipts/configuration';
import { selectFieldControl } from '@/lib/testing/select-field';

const mock = vi.hoisted(() => ({
  context: vi.fn(),
  bridgeList: vi.fn(),
}));

vi.mock('@/server/trpc', () => ({ createTRPCContext: mock.context }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({}),
    pharmacySales: {
      counterBranches: {
        useQuery: () => ({
          data: {
            branches: [
              { id: 'main', name: 'Main', code: 'MAIN' },
              { id: 'west', name: 'West', code: 'WEST' },
            ],
          },
        }),
      },
      counterReceiptFormat: {
        useQuery: () => ({ data: { layout: DEFAULT_RECEIPT_LAYOUT, revision: 1 } }),
      },
      counterSaveReceiptFormat: { useMutation: () => ({}) },
    },
    pharmacyPrinting: {
      bridges: { useQuery: mock.bridgeList },
      enrollBridge: { useMutation: () => ({}) },
      revokeBridge: { useMutation: () => ({}) },
    },
  },
}));

function session(role: 'ADMIN' | 'EMPLOYEE', effect?: 'DENY' | 'ALLOW', support = false) {
  mock.context.mockResolvedValue({
    session: { user: { id: 'actor', organizationId: 'shop', role, status: 'ACTIVE' } },
    support: support ? { supportSessionId: 'support', platformUserId: 'operator' } : null,
    entitlements: { organizationId: 'shop', enabledModules: ['pharmacy-counter'] },
    db: {
      user: {
        findUnique: async () => ({
          role,
          status: 'ACTIVE',
          organizationRole: null,
          permissionOverrides: effect ? [{ capability: 'admin:access', effect }] : [],
        }),
      },
    },
  });
}

beforeEach(() => {
  mock.bridgeList.mockReset().mockReturnValue({
    data: [
      { id: 'bridge', name: 'Front counter', status: 'ACTIVE', online: true, lastSeenAt: null },
    ],
  });
});

describe('Q23 printer settings', () => {
  it('offers a permitted owner the selected branch’s actions and keeps setup details out of the default view', async () => {
    session('ADMIN');
    render(await PharmacyPrinterSettingsPage());

    expect(screen.getByRole('button', { name: 'Enrol print bridge' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revoke' })).toBeInTheDocument();
    expect(screen.queryByText('Ask the owner to manage printers')).not.toBeInTheDocument();
    expect(screen.queryByText(/ESC\/POS/)).not.toBeInTheDocument();
    const setup = screen.getByText('More setup details').closest('details')!;
    expect(setup).not.toHaveAttribute('open');
    expect(within(setup).getByText(/queue:\/\/\/name/)).toBeInTheDocument();

    expect(mock.bridgeList).toHaveBeenLastCalledWith({ branchId: 'main' }, { retry: false });
    fireEvent.change(selectFieldControl(screen.getByRole('combobox', { name: 'Branch' })), {
      target: { value: 'west' },
    });
    expect(mock.bridgeList).toHaveBeenLastCalledWith({ branchId: 'west' }, { retry: false });
  });

  it.each([
    ['cashier', 'EMPLOYEE', undefined, false],
    ['administrator with an explicit deny', 'ADMIN', 'DENY', false],
    ['support acting as an administrator', 'ADMIN', undefined, true],
  ] as const)(
    'shows the owner guidance and no credential actions for a %s',
    async (_label, role, effect, support) => {
      session(role, effect, support);
      render(await PharmacyPrinterSettingsPage());

      expect(screen.getByText('Ask the owner to manage printers')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Enrol print bridge' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
      expect(mock.bridgeList).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Print test page' })).toBeEnabled();
    }
  );
});
