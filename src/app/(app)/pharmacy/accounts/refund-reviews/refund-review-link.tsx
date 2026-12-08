'use client';

import Link from 'next/link';
import { ChevronRight } from 'lucide-react';

import { useRefundReviewAccess } from './use-refund-review-access';

/** The Accounts index link: drawn only for a person the server lets open the screen. */
export function RefundReviewLink() {
  const access = useRefundReviewAccess();
  if (access.state !== 'allowed') return null;
  const waiting = access.reached.reduce(
    (sum, item) => sum + (item.status === 'ready' ? item.rows.length : 0),
    0
  );
  // A branch that could not be read is never counted as "nothing waiting".
  const unread = access.reached.some((item) => item.status === 'failed');
  return (
    <li>
      <Link
        href="/pharmacy/accounts/refund-reviews"
        className="group flex min-h-11 items-start justify-between gap-3 rounded-md border border-border-subtle bg-surface-card p-4 transition-colors hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="min-w-0">
          <span className="block text-sm font-semibold text-text-strong">
            Refunds waiting for a person
          </span>
          <span className="mt-1 block text-sm text-text-muted">
            {waiting > 0
              ? `${waiting} ${waiting === 1 ? 'refund needs' : 'refunds need'} a manager before closing.${unread ? ' Some branches could not be loaded.' : ''}`
              : unread
                ? 'Some branches could not be loaded.'
                : 'No refunds are waiting.'}
          </span>
        </span>
        <ChevronRight
          aria-hidden="true"
          className="mt-0.5 h-4 w-4 shrink-0 text-text-muted transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none"
        />
      </Link>
    </li>
  );
}
