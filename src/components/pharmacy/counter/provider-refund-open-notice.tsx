'use client';

import Link from 'next/link';

import { counterErrorMessage, isProviderRefundOpenError } from '@/lib/pharmacy/counter-messages';
import { trpc } from '@/lib/trpc';

/** Where a manager settles a refund that did not finish. */
export const PROVIDER_REFUND_REVIEW_PATH = '/pharmacy/accounts/refund-reviews';

/**
 * DEV-1073: what a shift or day close shows when it is refused. A refusal because a card or wallet
 * refund is not settled also says where to settle it. The link appears only for a person the
 * server lets open that screen (the same `open` call the screen itself makes); anyone else is told
 * to ask a manager, and no link is drawn that would lead to a refusal.
 */
export function CloseRefusalMessage({
  error,
  branchId,
  mode,
  className,
}: {
  error: unknown;
  branchId: string;
  mode?: 'PIN' | 'CODE';
  className?: string;
}) {
  const message = counterErrorMessage(error, mode);
  return (
    <div role="alert" className={className}>
      <p>{message}</p>
      {isProviderRefundOpenError(error) ? <ReviewPointer branchId={branchId} /> : null}
    </div>
  );
}

function ReviewPointer({ branchId }: { branchId: string }) {
  const access = trpc.pharmacyProviderRefunds.open.useQuery({ branchId }, { retry: false });
  if (access.isPending) return null;
  if (access.error)
    return <p className="mt-1">Ask a manager or owner to review it, then try again.</p>;
  return (
    <p className="mt-1">
      <Link
        href={`${PROVIDER_REFUND_REVIEW_PATH}?branch=${encodeURIComponent(branchId)}`}
        className="font-medium underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        Review refunds waiting for a person
      </Link>
    </p>
  );
}
