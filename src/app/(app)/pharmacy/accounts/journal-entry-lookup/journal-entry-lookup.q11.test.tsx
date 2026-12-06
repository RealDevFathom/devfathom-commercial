import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  context: vi.fn(),
  actor: vi.fn(),
  branches: vi.fn(),
}));
vi.mock('@/lib/pharmacy/accounts/journal-entry-lookup', () => ({
  journalEntryLookupRouter: { createCaller: () => ({ lookup: mocks.lookup }) },
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.actor }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.context }));

import JournalEntryLookupPage from './page';

// What the owner types: a date and a time on the organisation's clock.
const valid = {
  branchId: 'branch-1',
  entryId: 'entry-1',
  fromDate: '2026-08-01',
  fromTime: '00:00',
  toDate: '2026-08-02',
  toTime: '00:00',
};
async function html(query: Record<string, string | string[] | undefined>) {
  return renderToStaticMarkup(
    await JournalEntryLookupPage({ searchParams: Promise.resolve(query) })
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.actor.mockResolvedValue({ session: {}, organization: { id: 'org-1' }, support: null });
  // DEV-103: the branch picker lists the owner's active branches through this context.
  mocks.context.mockResolvedValue({
    session: { user: { id: 'owner-1', role: 'ADMIN' } },
    db: { pharmacyBranch: { findMany: mocks.branches } },
  });
  mocks.branches.mockResolvedValue([
    { id: 'branch-1', name: 'Main Branch' },
    { id: 'branch-2', name: 'Gulshan Branch' },
  ]);
  mocks.lookup.mockResolvedValue({ status: 'NOT_FOUND' });
});

it('renders paisa as rupees and preserves the negative branch-slice difference', async () => {
  mocks.lookup.mockResolvedValue({
    status: 'FOUND',
    entry: {
      id: 'entry-1',
      sourceKind: 'SALE',
      sourceId: 'sale-1',
      currency: 'PKR',
      occurredAt: '2026-08-01T01:00:00Z',
      reversesEntryId: null,
      lines: [
        { id: 'line-1', accountCode: 'CASH', side: 'CREDIT', amountMinor: '30000' },
        { id: 'line-2', accountCode: 'CASH', side: 'DEBIT', amountMinor: '9007199254740992' },
      ],
      debitMinor: '0',
      creditMinor: '30000',
      differenceMinor: '-30000',
    },
  });
  const output = await html(valid);
  expect(output).toContain('>Rs 300.00</td>');
  expect(output).toContain('>—</td>');
  expect(output).toContain('Rs 0.00 / Rs 300.00 / -Rs 300.00');
  expect(output).not.toContain('Amount (minor)');
});
