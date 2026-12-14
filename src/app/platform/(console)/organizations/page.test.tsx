import { selectFieldControl } from '@/lib/testing/select-field';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import OrganizationsPage from './page';

const mocks = vi.hoisted(() => ({
  requirePlatformRead: vi.fn(),
  withPlatformDb: vi.fn(),
  findMany: vi.fn(),
  findFirst: vi.fn(),
}));
vi.mock('@/lib/platform/page-access', () => ({ requirePlatformRead: mocks.requirePlatformRead }));
vi.mock('@/lib/tenancy/scoped-db', () => ({ withPlatformDb: mocks.withPlatformDb }));

const verticals = ['AGENCY', 'RESTAURANT', 'PHARMACY', 'HOSPITALITY'] as const;
const organizations = verticals.map((vertical) => ({
  id: vertical,
  displayName: `${vertical} workspace`,
  slug: vertical.toLowerCase(),
  vertical,
  status: 'ACTIVE',
  primaryContactEmail: null,
  package: null,
  deployments: [],
  deploymentMode: 'SHARED',
  seatLimit: 10,
  _count: { users: 2, modules: 3, contracts: 1 },
}));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requirePlatformRead.mockResolvedValue({ role: 'SUPER_ADMIN' });
  mocks.findMany.mockResolvedValue(organizations);
  mocks.findFirst.mockResolvedValue(null);
  mocks.withPlatformDb.mockImplementation((run) =>
    run({ organization: { findMany: mocks.findMany, findFirst: mocks.findFirst } })
  );
});
afterEach(cleanup);

describe('OrganizationsPage verticals', () => {
  it('shows every vertical in the unfiltered registry and selector', async () => {
    render(await OrganizationsPage({ searchParams: Promise.resolve({}) }));

    expect(mocks.requirePlatformRead).toHaveBeenCalledWith('/platform/organizations');
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {}, take: 250 }));
    expect(screen.getByRole('columnheader', { name: 'Vertical' })).toBeInTheDocument();
    const select = screen.getByRole('combobox', { name: 'Vertical' });
    expect(selectFieldControl(select)).toHaveValue('');
    expect(
      within(selectFieldControl(select))
        .getAllByRole('option', { hidden: true })
        .map((option) => option.getAttribute('value'))
    ).toEqual(['', ...verticals]);
    for (const [index, label] of ['Agency', 'Restaurant', 'Pharmacy', 'Hospitality'].entries()) {
      const row = screen
        .getByRole('link', { name: organizations[index].displayName })
        .closest('tr')!;
      expect(within(row).getByRole('cell', { name: label })).toBeInTheDocument();
    }
  });

  it.each(verticals)(
    'applies %s with the existing search and lifecycle filters',
    async (vertical) => {
      mocks.findMany.mockResolvedValue(
        organizations.filter((organization) => organization.vertical === vertical)
      );
      render(
        await OrganizationsPage({
          searchParams: Promise.resolve({ vertical, status: 'ACTIVE', q: '  workspace  ' }),
        })
      );

      expect(mocks.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            vertical,
            status: 'ACTIVE',
            OR: ['displayName', 'legalName', 'slug', 'primaryContactEmail'].map((field) => ({
              [field]: { contains: 'workspace', mode: 'insensitive' },
            })),
          },
        })
      );
      expect(selectFieldControl(screen.getByRole('combobox', { name: 'Vertical' }))).toHaveValue(
        vertical
      );
      expect(
        selectFieldControl(screen.getByRole('combobox', { name: 'Lifecycle status' }))
      ).toHaveValue('ACTIVE');
      expect(screen.getByPlaceholderText('Search name, slug, or contact')).toHaveValue('workspace');
      const form = screen.getByRole('button', { name: 'Apply filters' }).closest('form')!;
      expect(new FormData(form).get('vertical')).toBe(vertical);
      expect(screen.getAllByRole('row')).toHaveLength(2);
      expect(screen.getByRole('link', { name: `${vertical} workspace` })).toBeInTheDocument();
    }
  );

  it.each(['', 'INVALID', 'agency', ['AGENCY', 'PHARMACY']])(
    'ignores invalid or ambiguous vertical %j',
    async (vertical) => {
      render(await OrganizationsPage({ searchParams: Promise.resolve({ vertical }) }));
      expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
      expect(selectFieldControl(screen.getByRole('combobox', { name: 'Vertical' }))).toHaveValue(
        ''
      );
    }
  );

  it('preserves the selected vertical when no organizations match', async () => {
    mocks.findMany.mockResolvedValue([]);
    render(await OrganizationsPage({ searchParams: Promise.resolve({ vertical: 'PHARMACY' }) }));
    expect(screen.getByText('No organizations match these filters.')).toBeInTheDocument();
    expect(selectFieldControl(screen.getByRole('combobox', { name: 'Vertical' }))).toHaveValue(
      'PHARMACY'
    );
  });

  it('offers a bounded continuation with a unique tie-breaker and the original filters', async () => {
    const rows = Array.from({ length: 251 }, (_, index) => ({
      ...organizations[3],
      id: `org-${String(index).padStart(3, '0')}`,
      displayName: 'Same hotel name',
    }));
    mocks.findMany.mockResolvedValue(rows.slice(0, 250));
    mocks.findFirst.mockResolvedValueOnce({ id: 'org-250' });
    const filters = { status: 'ACTIVE', vertical: 'HOSPITALITY', q: 'Same hotel' };
    await OrganizationsPage({ searchParams: Promise.resolve(filters) });

    expect(mocks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 250,
        orderBy: [{ status: 'asc' }, { displayName: 'asc' }, { id: 'asc' }],
      })
    );
    expect(mocks.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({ status: 'ACTIVE', vertical: 'HOSPITALITY' }),
      orderBy: [{ status: 'asc' }, { displayName: 'asc' }, { id: 'asc' }],
      cursor: { id: 'org-249' },
      skip: 1,
      select: { id: true },
    });

    mocks.findFirst.mockResolvedValue({ id: 'org-249' });
    mocks.findMany.mockResolvedValue(rows.slice(250));
    render(
      await OrganizationsPage({
        searchParams: Promise.resolve({ ...filters, after: 'org-249' }),
      })
    );
    expect(mocks.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: [
            expect.objectContaining({ status: 'ACTIVE', vertical: 'HOSPITALITY' }),
            { id: 'org-249' },
          ],
        },
        select: { id: true },
      })
    );
    expect(mocks.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: { id: 'org-249' }, skip: 1, take: 250 })
    );
    expect(screen.getByRole('link', { name: 'Same hotel name' })).toHaveAttribute(
      'href',
      '/platform/organizations/org-250'
    );
    expect(screen.getByRole('link', { name: 'First page' })).toHaveAttribute(
      'href',
      '/platform/organizations?q=Same+hotel&status=ACTIVE&vertical=HOSPITALITY'
    );
    expect(screen.queryByRole('link', { name: 'Next page' })).not.toBeInTheDocument();
  });

  it('resets an out-of-filter cursor instead of using its sort position', async () => {
    render(
      await OrganizationsPage({
        searchParams: Promise.resolve({ vertical: 'HOSPITALITY', after: 'org-agency' }),
      })
    );
    expect(mocks.findFirst).toHaveBeenCalledWith({
      where: { AND: [{ vertical: 'HOSPITALITY' }, { id: 'org-agency' }] },
      select: { id: true },
    });
    expect(mocks.findMany.mock.lastCall?.[0]).not.toHaveProperty('cursor');
  });

  it('does not enter the database scope when access is denied', async () => {
    mocks.requirePlatformRead.mockRejectedValue(new Error('Forbidden'));
    await expect(
      OrganizationsPage({ searchParams: Promise.resolve({ vertical: 'AGENCY' }) })
    ).rejects.toThrow('Forbidden');
    expect(mocks.withPlatformDb).not.toHaveBeenCalled();
  });

  it('propagates database failure to the existing route error boundary', async () => {
    mocks.findMany.mockRejectedValue(new Error('Database unavailable'));
    await expect(OrganizationsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'Database unavailable'
    );
  });
});
