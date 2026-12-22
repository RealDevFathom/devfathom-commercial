import { TRPCError } from '@trpc/server';

import { DUPLICATE_RECORD_MESSAGE } from '@/server/trpc-database-errors';

/** The one refusal when someone acknowledges a recall for a branch they do not work at. */
export const RECALL_ACKNOWLEDGE_REFUSAL =
  'You can only acknowledge a recall for a branch you work at. Ask the pharmacy owner, or someone with access to every branch.';

/** The one refusal for a recall-wide action (confirm, dismiss, close, reverse, raise) the person cannot reach. */
export const RECALL_ALL_BRANCHES_REFUSAL =
  'This recall reaches branches you do not work at. Only the pharmacy owner, or someone with access to every branch, can do this.';

/**
 * The server's own plain sentence when a recall action is refused for branch reach, or null for
 * any other failure. Only these two sentences, which the server wrote for the user, are passed
 * on: nothing else from an error ever reaches the screen.
 */
export function recallReachRefusal(error: unknown): string | null {
  if (!(error instanceof TRPCError) || error.code !== 'FORBIDDEN') return null;
  return error.message === RECALL_ACKNOWLEDGE_REFUSAL ||
    error.message === RECALL_ALL_BRANCHES_REFUSAL
    ? error.message
    : null;
}

/** The recall is closed (or gone), so there is nothing left to acknowledge. */
export const RECALL_NOT_OPEN_REFUSAL =
  'This recall is no longer open, so it cannot be acknowledged.';

/** The branch holds none of the recalled stock. Names no other branch and no stock figure. */
export const RECALL_NOTHING_HERE_REFUSAL =
  'This branch holds none of the recalled stock, so there is nothing to acknowledge here.';

/** The branch has already acknowledged this recall. */
export const RECALL_ALREADY_ACKNOWLEDGED_REFUSAL =
  'This branch has already acknowledged this recall.';

const RECALL_STATE_REFUSALS = new Set([
  RECALL_NOT_OPEN_REFUSAL,
  RECALL_NOTHING_HERE_REFUSAL,
  RECALL_ALREADY_ACKNOWLEDGED_REFUSAL,
]);

/**
 * The server's own plain sentence when an acknowledgement is refused for a state reason (closed,
 * nothing held here, already done), or null for any other failure. Only these three sentences pass (the already-done one
 * arrives as the duplicate CONFLICT).
 */
export function recallStateRefusal(error: unknown): string | null {
  if (!(error instanceof TRPCError)) return null;
  // A repeat acknowledgement (a stale page, or two people at once) hits the unique constraint
  // and arrives as the ordinary duplicate CONFLICT: say it plainly.
  if (error.code === 'CONFLICT' && error.message === DUPLICATE_RECORD_MESSAGE)
    return RECALL_ALREADY_ACKNOWLEDGED_REFUSAL;
  if (error.code !== 'BAD_REQUEST') return null;
  return RECALL_STATE_REFUSALS.has(error.message) ? error.message : null;
}
