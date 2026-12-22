import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { resolveActor } = vi.hoisted(() => ({ resolveActor: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: resolveActor }));
vi.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock('./hr-content', () => ({ HRContent: () => <p>HR console</p> }));

import HRPage from './page';

describe('HR page access', () => {
  beforeEach(() => resolveActor.mockReset());

  it('tells a pharmacy member who is not the owner or HR, in plain words, and does not redirect', async () => {
    resolveActor.mockResolvedValue({
      session: { user: { role: 'EMPLOYEE' } },
      organization: { vertical: 'PHARMACY' },
    });
    render(await HRPage());
    expect(
      screen.getByText('Only the owner or HR can open this page. Ask your owner.')
    ).toBeVisible();
    expect(screen.queryByText('HR console')).not.toBeInTheDocument();
  });

  it('still redirects people outside a pharmacy workspace', async () => {
    resolveActor.mockResolvedValue({
      session: { user: { role: 'EMPLOYEE' } },
      organization: { vertical: 'AGENCY' },
    });
    await expect(HRPage()).rejects.toThrow('redirect:/dashboard');
  });

  it('opens for HR', async () => {
    resolveActor.mockResolvedValue({
      session: { user: { role: 'HR' } },
      organization: { vertical: 'PHARMACY' },
    });
    render(await HRPage());
    expect(screen.getByText('HR console')).toBeVisible();
  });
});
