import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { dateOnly } from '../_lib/console';
import { FollowUpQueue } from './follow-up-queue';

it('shows the observation on the branch clock and the supplier deadline as a date', () => {
  render(
    <FollowUpQueue
      branchId="branch"
      timeZone="Asia/Karachi"
      queue={{
        asOf: '2026-12-04T20:30:00Z',
        coverage: 'complete',
        claims: [],
        excluded: 0,
        dispatch: [
          {
            id: 'return',
            reference: 'R1',
            supplier: 'Test Supplier',
            deadline: Date.parse('2026-12-05'),
            state: 'review',
          },
        ],
      }}
    />
  );
  expect(screen.getByText(/As of 5 Dec 2026, 1:30 AM PKT/)).toBeVisible();
  expect(
    screen.getByText(`Earliest recorded deadline: ${dateOnly(new Date('2026-12-05'))}`)
  ).toBeVisible();
});
