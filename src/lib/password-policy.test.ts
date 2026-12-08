import { describe, expect, it } from 'vitest';

import {
  anonymousTokenInput,
  invitationAcceptInput,
  passwordResetInput,
} from './auth/anonymous-inputs';
import { passwordMeetsPolicy, passwordRules, passwordSchema } from './password-policy';

describe('password policy', () => {
  it('keeps the live checklist and server schema aligned for valid passwords', () => {
    const password = 'Control9!';

    expect(passwordMeetsPolicy(password)).toBe(true);
    expect(passwordRules.every((rule) => rule.test(password))).toBe(true);
    expect(passwordSchema.safeParse(password).success).toBe(true);
  });

  it.each([
    ['too short', 'Abc123'],
    ['missing lowercase', 'CONTROL9!'],
    ['missing uppercase', 'control9!'],
    ['missing number', 'Control!!'],
  ])('rejects %s passwords', (_case, password) => {
    expect(passwordMeetsPolicy(password)).toBe(false);
    expect(passwordSchema.safeParse(password).success).toBe(false);
  });
});

describe('anonymous credential input limits', () => {
  it.each([
    ['Aa1' + 'x'.repeat(69), true],
    ['Aa1' + 'x'.repeat(70), false],
    ['Aa1' + 'é'.repeat(34) + 'x', true],
    ['Aa1' + 'é'.repeat(35), false],
    ['Aa1' + '😀'.repeat(17) + 'x', true],
    ['Aa1' + '😀'.repeat(17) + 'xx', false],
  ] as const)('checks the UTF-8 length of %s', (password, valid) => {
    expect(passwordMeetsPolicy(password)).toBe(valid);
    const results = [
      passwordSchema.safeParse(password),
      invitationAcceptInput.safeParse({ token: 't', password, phone: '123' }),
      passwordResetInput.safeParse({ token: 't', newPassword: password }),
    ];
    for (const result of results) {
      expect(result.success).toBe(valid);
      if (!valid) {
        expect(result.error?.issues[0].message).toBe(
          'Use at most 72 characters (fewer if you use symbols or non-English letters)'
        );
      }
    }
  });

  it.each([
    [200, true],
    [201, false],
  ] as const)('checks a %i-character token', (length, valid) => {
    const token = 't'.repeat(length);
    expect(anonymousTokenInput.safeParse({ token }).success).toBe(valid);
    expect(
      invitationAcceptInput.safeParse({ token, password: 'Control9!', phone: '123' }).success
    ).toBe(valid);
    expect(passwordResetInput.safeParse({ token, newPassword: 'Control9!' }).success).toBe(valid);
  });
});
