import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ALL_VERTICALS } from '@/lib/vertical-catalog';

const mocks = vi.hoisted(() => ({ vertical: 'AGENCY' as string, enabledModules: [] as string[] }));

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@/components/entitlements-provider', () => ({
  useEntitlements: () => mocks,
}));
vi.mock('@/lib/trpc', () => ({ trpc: {} }));

import { ProjectsShortcut, WorkspaceBrandLink } from './topbar';

afterEach(cleanup);

describe('Topbar projects shortcut', () => {
  it.each(ALL_VERTICALS)('is hidden without Projects for %s', (vertical) => {
    mocks.vertical = vertical;
    mocks.enabledModules = [];
    render(<ProjectsShortcut />);
    expect(screen.queryByRole('link', { name: 'Open projects' })).not.toBeInTheDocument();
  });

  it('names the university workspace without granting Projects', () => {
    mocks.vertical = 'UNIVERSITY';
    mocks.enabledModules = [];
    render(
      <>
        <WorkspaceBrandLink vertical="UNIVERSITY" />
        <ProjectsShortcut />
      </>
    );
    expect(screen.getByText('University workspace')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open projects' })).not.toBeInTheDocument();
  });

  it.each(ALL_VERTICALS)('stays available for %s', (vertical) => {
    mocks.vertical = vertical;
    mocks.enabledModules = ['projects'];
    render(<ProjectsShortcut />);
    expect(screen.getByRole('link', { name: 'Open projects' })).toHaveAttribute(
      'href',
      '/projects'
    );
  });
});
