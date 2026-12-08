import { TRPCError } from '@trpc/server';

/** Length limits of the written reason a pharmacist gives when releasing a recalled batch. */
export const RELEASE_REASON_MIN = 5;
export const RELEASE_REASON_MAX = 500;

export const RELEASE_FAILED_MESSAGE =
  'The batch could not be released. Review the reason and try again.';
export const RELEASE_REASON_MESSAGE = `Give a reason of ${RELEASE_REASON_MIN} to ${RELEASE_REASON_MAX} characters.`;

/** Trim the way the server does, and say whether the reason is long enough to send. */
export function releaseReasonProblem(raw: string): string | null {
  const reason = raw.trim();
  return reason.length < RELEASE_REASON_MIN || reason.length > RELEASE_REASON_MAX
    ? RELEASE_REASON_MESSAGE
    : null;
}

/**
 * The server's own plain sentence for a refused release (open recall, no permission, batch
 * already released, batch not found, bad reason). The client never decides on its own: it
 * repeats what the server said, and falls back to one generic sentence for anything else.
 */
export function releaseBatchRefusal(error: unknown): string {
  if (!(error instanceof TRPCError)) return RELEASE_FAILED_MESSAGE;
  if (error.code === 'NOT_FOUND') return 'This batch could not be found in your pharmacy.';
  if (
    error.code === 'FORBIDDEN' ||
    error.code === 'CONFLICT' ||
    error.code === 'UNAUTHORIZED' ||
    error.code === 'BAD_REQUEST'
  ) {
    // A schema failure carries a JSON dump of the field errors, not a sentence.
    if (error.code === 'BAD_REQUEST' && error.message.trimStart().startsWith('['))
      return RELEASE_REASON_MESSAGE;
    return error.message || RELEASE_FAILED_MESSAGE;
  }
  return RELEASE_FAILED_MESSAGE;
}
