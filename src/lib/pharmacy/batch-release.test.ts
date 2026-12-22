import { TRPCError } from '@trpc/server';
import { describe, expect, it } from 'vitest';

import {
  RELEASE_FAILED_MESSAGE,
  RELEASE_REASON_MESSAGE,
  releaseBatchRefusal,
  releaseReasonProblem,
} from './batch-release';

describe('releaseBatchRefusal', () => {
  it.each([
    ['CONFLICT', 'Close the open recall before reactivating this batch.'],
    ['FORBIDDEN', 'You do not have permission for this action.'],
    ['FORBIDDEN', 'A support session cannot do this. It would create or change sign-in details.'],
    ['CONFLICT', 'This batch has already been released. Refresh the page to see who released it.'],
  ] as const)('repeats the server sentence for a %s refusal', (code, message) => {
    expect(releaseBatchRefusal(new TRPCError({ code, message }))).toBe(message);
  });

  it('names a batch outside the pharmacy as not found, without the server text', () => {
    expect(releaseBatchRefusal(new TRPCError({ code: 'NOT_FOUND', message: 'NOT_FOUND' }))).toBe(
      'This batch could not be found in your pharmacy.'
    );
  });

  it('turns a schema failure into the reason rule, and anything else into one generic line', () => {
    expect(
      releaseBatchRefusal(new TRPCError({ code: 'BAD_REQUEST', message: '[{"code":"too_big"}]' }))
    ).toBe(RELEASE_REASON_MESSAGE);
    expect(releaseBatchRefusal(new Error('connection refused at 10.0.0.4'))).toBe(
      RELEASE_FAILED_MESSAGE
    );
    expect(
      releaseBatchRefusal(new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'x' }))
    ).toBe(RELEASE_FAILED_MESSAGE);
  });
});

describe('releaseReasonProblem', () => {
  it('accepts a trimmed reason of 5 to 500 characters only', () => {
    expect(releaseReasonProblem('  abcd  ')).toBe(RELEASE_REASON_MESSAGE);
    expect(releaseReasonProblem('abcde')).toBeNull();
    expect(releaseReasonProblem('x'.repeat(500))).toBeNull();
    expect(releaseReasonProblem('x'.repeat(501))).toBe(RELEASE_REASON_MESSAGE);
  });
});
