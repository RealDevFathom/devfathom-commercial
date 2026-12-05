import { describe, expect, it } from 'vitest';

import { transferErrorMessage } from './transfer-presentation';

describe('transfer licence refusal copy', () => {
  // Today the router returns the same bare code for either branch.
  it.each([
    { branch: 'sending', action: 'dispatch' },
    { branch: 'receiving', action: 'allocate' },
  ] as const)('uses the agreed fallback for the $branch branch refusal', ({ action }) => {
    expect(transferErrorMessage(action, new Error('PREMISES_NOT_LICENSED'))).toBe(
      'The receiving branch has no drug sale licence recorded. The owner can add it under Regulatory.'
    );
  });
});
