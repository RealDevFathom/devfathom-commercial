import { TRPCError } from '@trpc/server';
import { describe, expect, it } from 'vitest';

import {
  RECALL_ACKNOWLEDGE_REFUSAL,
  RECALL_ALL_BRANCHES_REFUSAL,
  RECALL_ALREADY_ACKNOWLEDGED_REFUSAL,
  RECALL_NOT_OPEN_REFUSAL,
  RECALL_NOTHING_HERE_REFUSAL,
  recallReachRefusal,
  recallStateRefusal,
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

describe('recallStateRefusal', () => {
  it('repeats the plain sentences for a state refusal, and nothing else', () => {
    for (const message of [RECALL_NOT_OPEN_REFUSAL, RECALL_NOTHING_HERE_REFUSAL])
      expect(recallStateRefusal(new TRPCError({ code: 'BAD_REQUEST', message }))).toBe(message);
    expect(
      recallStateRefusal(
        new TRPCError({ code: 'CONFLICT', message: 'A record with these details already exists.' })
      )
    ).toBe(RECALL_ALREADY_ACKNOWLEDGED_REFUSAL);
    expect(
      recallStateRefusal(new TRPCError({ code: 'CONFLICT', message: 'something else' }))
    ).toBeNull();
    expect(
      recallStateRefusal(new TRPCError({ code: 'BAD_REQUEST', message: 'INVALID_STATE' }))
    ).toBeNull();
    expect(
      recallStateRefusal(new TRPCError({ code: 'FORBIDDEN', message: RECALL_NOTHING_HERE_REFUSAL }))
    ).toBeNull();
    expect(recallStateRefusal(new Error(RECALL_NOTHING_HERE_REFUSAL))).toBeNull();
  });

  it('names no other branch and no stock figure', () => {
    for (const m of [
      RECALL_NOT_OPEN_REFUSAL,
      RECALL_NOTHING_HERE_REFUSAL,
      RECALL_ALREADY_ACKNOWLEDGED_REFUSAL,
    ])
      expect(m).not.toMatch(/\d/);
  });
});
