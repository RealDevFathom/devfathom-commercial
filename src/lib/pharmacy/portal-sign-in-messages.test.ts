import { describe, expect, it } from 'vitest';

import { portalSignInMessages } from './portal-sign-in-messages';

describe('portal sign-in copy shared by the join page, form and HTTP responses', () => {
  it.each([
    ['invalidLink', 'This link is no longer valid. Ask the pharmacy for a new one.'],
    [
      'setup',
      'The pharmacy has not finished setting up WhatsApp. Please ask the pharmacy for help.',
    ],
    [
      'delivery',
      'We could not send the code right now. Please try again shortly, or ask the pharmacy.',
    ],
    ['unexpected', 'Something went wrong on our side. Please try again.'],
  ] as const)('keeps the customer-facing recovery instruction for %s', (reason, message) => {
    expect(portalSignInMessages[reason]).toBe(message);
  });
});
