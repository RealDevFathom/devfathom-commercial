import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { resolveActor } = vi.hoisted(() => ({ resolveActor: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: resolveActor }));
vi.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock('./stats-content', () => ({ TeamStatsContent: () => <p>Team insights console</p> }));

import TeamStatsPage from './page';

describe('team insights access', () => {
  beforeEach(() => resolveActor.mockReset());

  it('tells a pharmacy member who is not the owner, in plain words, and does not redirect', async () => {
    resolveActor.mockResolvedValue({
      session: { user: { role: 'MANAGER' } },
      organization: { vertical: 'PHARMACY' },
    });
    render(await TeamStatsPage());
    expect(screen.getByText('Only the owner can see team insights. Ask your owner.')).toBeVisible();
    expect(screen.queryByText('Team insights console')).not.toBeInTheDocument();
  });

  it('still redirects people outside a pharmacy workspace', async () => {
    resolveActor.mockResolvedValue({
      session: { user: { role: 'MANAGER' } },
      organization: { vertical: 'AGENCY' },
    });
    await expect(TeamStatsPage()).rejects.toThrow('redirect:/dashboard');
  });

  it('opens for the owner', async () => {
    resolveActor.mockResolvedValue({
      session: { user: { role: 'ADMIN' } },
      organization: { vertical: 'PHARMACY' },
    });
    render(await TeamStatsPage());
    expect(screen.getByText('Team insights console')).toBeVisible();
  });
});
