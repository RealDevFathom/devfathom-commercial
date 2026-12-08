import { describe, expect, it } from 'vitest';

import { refillCycleOpensBy } from './refill-subscription-rules';

describe('refillCycleOpensBy', () => {
  it('does not open a cycle a calendar day early over a spring-forward transition', () => {
    const subscription = { nextDueAt: new Date('2026-03-09T04:30:00.000Z'), reminderLeadDays: 1 };
    expect(
      refillCycleOpensBy(subscription, 'America/New_York', new Date('2026-03-08T04:59:59.999Z'))
    ).toBe(false);
    expect(
      refillCycleOpensBy(subscription, 'America/New_York', new Date('2026-03-08T05:00:00.000Z'))
    ).toBe(true);
  });
});
