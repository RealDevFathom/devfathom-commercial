import { randomUUID } from 'node:crypto';
import type { ComponentProps } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withPlatformDb } from '@/lib/tenancy/scoped-db';
import OrganizationsPage from './page';

vi.mock('@/lib/platform/page-access', () => ({
  requirePlatformRead: vi.fn().mockResolvedValue({ role: 'SUPER_ADMIN' }),
}));
vi.mock('next/link', () => ({
  default: (props: ComponentProps<'a'>) => <a {...props} />,
}));

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;

afterEach(cleanup);

describe.skipIf(!url)('Organization registry against restricted PostgreSQL', () => {
  it('offers the 251st filtered match without overlap when names and statuses tie', async () => {
    const key = `pl03-${randomUUID()}`;
    const name = `Synthetic registry ${key}`;
    const hotels = Array.from(
      { length: 251 },
      (_, index) => `${key}-h-${String(index).padStart(3, '0')}`
    );
    const agency = `${key}-agency`;
    await withPlatformDb(async (db) => {
      const [role] = await db.$queryRaw<{ restricted: boolean }[]>`
        SELECT NOT rolsuper AND NOT rolbypassrls AS restricted
        FROM pg_roles WHERE rolname = current_user
      `;
      expect(role.restricted).toBe(true);
      await db.organization.createMany({
        data: [...hotels, agency].map((id) => ({
          id,
          slug: id,
          displayName: name,
          legalName: name,
          status: 'ACTIVE',
          vertical: id === agency ? 'AGENCY' : 'HOSPITALITY',
        })),
      });
    });

    try {
      const filters = { q: key, status: 'ACTIVE', vertical: 'HOSPITALITY' };
      render(await OrganizationsPage({ searchParams: Promise.resolve(filters) }));
      const next = screen.getByRole('link', { name: 'Next page' });
      expect(
        screen.getAllByRole('link', { name }).map((link) => link.getAttribute('href'))
      ).toEqual(hotels.slice(0, 250).map((id) => `/platform/organizations/${id}`));
      const nextQuery = Object.fromEntries(
        new URL(next.getAttribute('href')!, 'http://test.local').searchParams
      );
      expect(nextQuery).toMatchObject({ ...filters, after: hotels[249] });
      cleanup();

      render(await OrganizationsPage({ searchParams: Promise.resolve(nextQuery) }));
      expect(screen.getByRole('link', { name })).toHaveAttribute(
        'href',
        `/platform/organizations/${hotels[250]}`
      );
      expect(screen.queryByRole('link', { name: 'Next page' })).not.toBeInTheDocument();

      cleanup();
      render(
        await OrganizationsPage({ searchParams: Promise.resolve({ ...filters, after: agency }) })
      );
      expect(screen.getAllByRole('link', { name })[0]).toHaveAttribute(
        'href',
        `/platform/organizations/${hotels[0]}`
      );
      expect(screen.queryByRole('link', { name: 'First page' })).not.toBeInTheDocument();
    } finally {
      await withPlatformDb((db) =>
        db.organization.deleteMany({ where: { id: { in: [...hotels, agency] } } })
      );
    }
  }, 30_000);
});
