import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn(),
  resolveTenantActor: vi.fn(),
  createTRPCContext: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/abac', () => ({
  can: mocks.can,
  subjectFromSession: (user: unknown) => ({ user }),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.resolveTenantActor }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.createTRPCContext }));
vi.mock('@/components/pharmacy/owner-import-wizard', () => ({
  OwnerImportWizard: () => <div data-testid="wizard" />,
}));

import OwnerOpeningStockImportPage from './page';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveTenantActor.mockResolvedValue({
    session: { user: { id: 'user_1' } },
    organization: { id: 'org_a' },
    support: null,
  });
  mocks.createTRPCContext.mockResolvedValue({
    session: { user: { id: 'user_1' } },
    db: {},
    requestMeta: { ip: '127.0.0.1' },
  });
});

describe('opening stock import page guard', () => {
  it('admits a person holding admin:access', async () => {
    mocks.can.mockImplementation(
      async (_subject: unknown, action: string) => action === 'admin:access'
    );
    render(await OwnerOpeningStockImportPage());
    expect(screen.getByTestId('wizard')).toBeInTheDocument();
    expect(mocks.can).toHaveBeenCalledWith(
      expect.anything(),
      'admin:access',
      undefined,
      expect.anything()
    );
  });

  it('refuses a person without admin:access and shows no wizard', async () => {
    mocks.can.mockResolvedValue(false);
    render(await OwnerOpeningStockImportPage());
    expect(screen.queryByTestId('wizard')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('access to import opening stock');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Import opening stock');
  });
});
