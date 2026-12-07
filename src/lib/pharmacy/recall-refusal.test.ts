import { TRPCError } from '@trpc/server';
import { describe, expect, it } from 'vitest';

import {
  RECALL_ACKNOWLEDGE_REFUSAL,
  RECALL_ALL_BRANCHES_REFUSAL,
  recallReachRefusal,
} from './recall-refusal';

describe('recallReachRefusal', () => {
  it('repeats the two plain sentences the server wrote for a refused recall action', () => {
    for (const message of [RECALL_ACKNOWLEDGE_REFUSAL, RECALL_ALL_BRANCHES_REFUSAL])
      expect(recallReachRefusal(new TRPCError({ code: 'FORBIDDEN', message }))).toBe(message);
  });

  it('passes nothing else through: other messages, codes and errors stay generic', () => {
    expect(
      recallReachRefusal(
        new TRPCError({ code: 'FORBIDDEN', message: 'relation "x" does not exist' })
      )
    ).toBeNull();
    expect(recallReachRefusal(new TRPCError({ code: 'FORBIDDEN' }))).toBeNull();
    expect(
      recallReachRefusal(
        new TRPCError({ code: 'BAD_REQUEST', message: RECALL_ALL_BRANCHES_REFUSAL })
      )
    ).toBeNull();
    expect(recallReachRefusal(new Error(RECALL_ALL_BRANCHES_REFUSAL))).toBeNull();
    expect(recallReachRefusal(undefined)).toBeNull();
  });
});
