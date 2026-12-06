import { describe, expect, it } from 'vitest';

import { transferErrorMessage } from './transfer-presentation';

describe('transfer licence refusal copy', () => {
  it.each([
    { branch: 'sending', action: 'dispatch', code: 'SENDING_PREMISES_NOT_LICENSED' },
    { branch: 'receiving', action: 'allocate', code: 'RECEIVING_PREMISES_NOT_LICENSED' },
  ] as const)('names the $branch branch when it has no licence', ({ action, branch, code }) => {
    expect(transferErrorMessage(action, new Error(code))).toBe(
      `The ${branch} branch has no drug sale licence recorded. The owner can add it under Regulatory.`
    );
  });
});
