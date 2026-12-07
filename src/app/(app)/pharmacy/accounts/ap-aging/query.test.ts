import { describe, expect, it } from 'vitest';

import { parseAgingQuery } from './query';

const now = new Date('2026-06-15T08:00:00.000Z');

describe('parseAgingQuery as-of day', () => {
  it.each(['2024-04-31', '2023-02-29', '2024-02-30', '2024-13-01', '2024-00-10'])(
    'rejects the impossible day %s',
    (asOf) => {
      expect(parseAgingQuery({ asOf }, now, 'UTC')).toEqual({ asOf: '2026-06-15', invalid: true });
    }
  );

  it.each(['2024-02-29', '2024-04-30', '2026-06-15'])('keeps the real day %s', (asOf) => {
    expect(parseAgingQuery({ asOf }, now, 'UTC')).toEqual({ asOf });
  });
});
