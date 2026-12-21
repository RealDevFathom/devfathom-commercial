import { expect, it } from 'vitest';

import { EXPIRY_CLAIM_MAX_POSITIONS } from './expiry-claim';

it('keeps the shared board and mutation limit at 100 stock positions per draft', () => {
  // The callers' suites test batching and refusing overflow relative to this
  // constant. Pin the business limit independently so they cannot drift together.
  expect(EXPIRY_CLAIM_MAX_POSITIONS).toBe(100);
});
