import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/entitlements', () => ({ hasModule: vi.fn() }));

import { hasModule } from '@/lib/entitlements';
import { readBrandMixAccess } from './brand-mix-access';

// The real permission check runs here, against the same kind of fake database the router's own
// access tests use, so the tab follows the permissions `higherMarginBrandMix` accepts.
function context(rules: { capability: string; effect: 'ALLOW' | 'DENY' }[]) {
  return {
    db: {
      user: {
        findUnique: vi.fn(async () => ({
          status: 'ACTIVE',
          organizationId: 'org-1',
          organizationRole: { permissions: rules },
          permissionOverrides: [],
        })),
      },
      auditLog: { create: vi.fn().mockResolvedValue({ id: 'audit-1' }) },
    },
    entitlements: { organizationId: 'org-1', enabledModules: ['pharmacy-counter'], modules: [] },
    session: {
      user: { id: 'user-1', role: 'EMPLOYEE', status: 'ACTIVE', organizationId: 'org-1' },
    },
  } as unknown as Parameters<typeof readBrandMixAccess>[0];
}

describe('Brand mix tab access', () => {
  it.each(['pharmacy:procurement', 'pharmacy:dispense', 'pharmacy:manage'])(
    'offers the tab to someone who holds %s',
    async (capability) => {
      vi.mocked(hasModule).mockReturnValue(true);
      expect(await readBrandMixAccess(context([{ capability, effect: 'ALLOW' }]))).toBe(true);
    }
  );

  it('offers the tab to a solo owner holding every pharmacy permission', async () => {
    vi.mocked(hasModule).mockReturnValue(true);
    expect(await readBrandMixAccess(context([{ capability: 'pharmacy:*', effect: 'ALLOW' }]))).toBe(
      true
    );
  });

  it('hides the tab from a cashier, who never sees margins', async () => {
    vi.mocked(hasModule).mockReturnValue(true);
    const cashier = context([
      { capability: 'pharmacy:counter', effect: 'ALLOW' },
      { capability: 'pharmacy:orders', effect: 'ALLOW' },
    ]);
    expect(await readBrandMixAccess(cashier)).toBe(false);
  });

  it('hides the tab when the permission is explicitly denied', async () => {
    vi.mocked(hasModule).mockReturnValue(true);
    const denied = context([
      { capability: 'pharmacy:procurement', effect: 'ALLOW' },
      { capability: 'pharmacy:procurement', effect: 'DENY' },
    ]);
    expect(await readBrandMixAccess(denied)).toBe(false);
  });

  it('hides the tab when the counter module is not licensed', async () => {
    vi.mocked(hasModule).mockReturnValue(false);
    const buyer = context([{ capability: 'pharmacy:procurement', effect: 'ALLOW' }]);
    expect(await readBrandMixAccess(buyer)).toBe(false);
    expect(hasModule).toHaveBeenCalledWith(expect.anything(), 'pharmacy-counter');
  });

  it('hides the tab when there is no signed-in person or the check fails', async () => {
    vi.mocked(hasModule).mockReturnValue(true);
    expect(await readBrandMixAccess(null)).toBe(false);
    const broken = context([{ capability: 'pharmacy:manage', effect: 'ALLOW' }]);
    (broken as unknown as { db: { user: { findUnique: () => never } } }).db.user.findUnique =
      () => {
        throw new Error('down');
      };
    expect(await readBrandMixAccess(broken)).toBe(false);
  });
});
