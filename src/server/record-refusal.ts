import { TRPCError } from '@trpc/server';

/**
 * One refusal for a record that is absent and a record the caller may not reach.
 *
 * A caller who is refused differently for an id that exists in a branch they are not
 * assigned to than for an id that does not exist can probe which ids exist. Run a
 * branch-scope check on an already looked-up record through this, and the FORBIDDEN it
 * raises (or BAD_REQUEST, for a branch reference that is not in the workspace) is
 * answered exactly as an absent record is. Access is unchanged: only the code and
 * message of the refusal differ.
 */
export const RECORD_NOT_FOUND = 'NOT_FOUND';

export function recordNotFound(message: string = RECORD_NOT_FOUND): TRPCError {
  return new TRPCError({ code: 'NOT_FOUND', message });
}

export async function absentWhenOutOfScope<T>(
  run: () => Promise<T>,
  message: string = RECORD_NOT_FOUND,
  codes: ReadonlyArray<TRPCError['code']> = ['FORBIDDEN']
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof TRPCError && codes.includes(error.code)) throw recordNotFound(message);
    throw error;
  }
}
