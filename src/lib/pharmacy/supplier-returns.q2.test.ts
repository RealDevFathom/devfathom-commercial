import { expect, it } from 'vitest';
import { assertReturnWindowOpen, returnWindowDaysLeft } from './supplier-returns';
import { returnWindowState } from './purchasing-console';
import { supplierCreditFollowUp } from './supplier-credit-follow-up';

const deadline = new Date('2026-12-05');
const scope = { organizationId: 'org', branchId: 'branch' };

it.each([
  ['2026-12-04T09:00:00+05:00', 1],
  ['2026-12-05T09:00:00+05:00', 0],
  ['2026-12-05T23:59:00+05:00', 0],
  ['2026-12-06T00:00:00+05:00', -1],
] as const)('agrees on the return window at %s', (instant, days) => {
  const open = days >= 0;
  const at = new Date(instant);
  const timeZone = 'Asia/Karachi';
  expect(returnWindowDaysLeft(deadline, at, timeZone)).toBe(days);
  const check = () => assertReturnWindowOpen({ returnWindowEndsAt: deadline, at, timeZone });
  if (open) expect(check).not.toThrow();
  else expect(check).toThrow('RETURN_WINDOW_CLOSED');
  expect(returnWindowState(deadline, at, timeZone)).toBe(open ? 'CLOSING' : 'CLOSED');
  const queue = supplierCreditFollowUp({
    scope,
    asOf: at,
    coverage: 'complete',
    credits: [],
    returns: [
      {
        ...scope,
        id: 'test-return',
        supplierId: 'supplier',
        supplier: { name: 'Test Supplier' },
        reference: 'R1',
        status: 'SUBMITTED',
        dispatchedAt: null,
        returnWindowTimeZone: timeZone,
        lines: [{ returnWindowEndsAt: deadline }],
        debitNotes: [],
      },
    ],
  });
  expect(queue.dispatch[0]?.state).toBe(open ? 'review' : 'closed');
});

it('preserves the printed date west of UTC across the fall clock change', () => {
  const deadline = new Date('2026-11-01');
  const timeZone = 'America/New_York';
  expect(returnWindowDaysLeft(deadline, new Date('2026-11-01T23:59:59-05:00'), timeZone)).toBe(0);
  expect(returnWindowDaysLeft(deadline, new Date('2026-11-02T00:00:00-05:00'), timeZone)).toBe(-1);
});
