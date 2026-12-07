import { TRPCError } from '@trpc/server';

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
