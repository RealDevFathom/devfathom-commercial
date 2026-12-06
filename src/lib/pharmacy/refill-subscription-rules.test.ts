import { describe, expect, it } from 'vitest';

import {
  DAY_MS,
  nextCycleDueAt,
  REFILL_SUBSCRIPTION_DEFAULTS,
  REFILL_SUBSCRIPTION_LIMITS,
  isRefillCycleCampaignKey,
  refillCycleCampaignKey,
  refillCycleOpensBy,
  refillSubscriptionReminder,
  refillSubscriptionReminderDue,
} from './refill-subscription-rules';

describe('nextCycleDueAt', () => {
  const dueAt = new Date('2028-02-28T20:15:00.123Z');

  it.each([
    [-1, '2028-02-27T20:15:00.123Z'],
    [0, '2028-02-28T20:15:00.123Z'],
    [1, '2028-02-29T20:15:00.123Z'],
    [30, '2028-03-29T20:15:00.123Z'],
    [180, '2028-08-26T20:15:00.123Z'],
  ])('offsets by %i elapsed days without mutating or rounding the input', (days, expected) => {
    const next = nextCycleDueAt(dueAt, days);
    expect(next.toISOString()).toBe(expected);
    expect(next).not.toBe(dueAt);
    expect(dueAt.toISOString()).toBe('2028-02-28T20:15:00.123Z');
  });

  it('defines schedule defaults and inclusive limits consumed by subscription validation', () => {
    expect(DAY_MS).toBe(86_400_000);
    expect(REFILL_SUBSCRIPTION_DEFAULTS).toEqual({ cycleDays: 30, reminderLeadDays: 3 });
    expect(REFILL_SUBSCRIPTION_LIMITS).toEqual({
      packsPerCycle: { min: 1, max: 100 },
      cycleDays: { min: 1, max: 180 },
      reminderLeadDays: { min: 0, max: 30 },
    });
  });
});

describe('refillCycleOpensBy', () => {
  it.each([0, 3, 30])('opens at the local midnight of the opening day with lead %i', (lead) => {
    const midnight = Date.parse('2028-02-28T19:00:00.000Z');
    const subscription = {
      nextDueAt: new Date(midnight + lead * 86_400_000 + 15 * 3_600_000),
      reminderLeadDays: lead,
    };
    expect(refillCycleOpensBy(subscription, 'Asia/Karachi', new Date(midnight - 1))).toBe(false);
    expect(refillCycleOpensBy(subscription, 'Asia/Karachi', new Date(midnight))).toBe(true);
    expect(refillCycleOpensBy(subscription, 'Asia/Karachi', new Date(midnight + 86_400_000))).toBe(
      true
    );
    expect(refillCycleOpensBy(subscription, 'UTC', new Date(midnight))).toBe(false);
  });

  // Known bug: subtracting elapsed 24-hour days can land on the wrong local date at DST.
  it.fails('does not open a cycle a calendar day early over a spring-forward transition', () => {
    const subscription = { nextDueAt: new Date('2026-03-09T04:30:00.000Z'), reminderLeadDays: 1 };
    expect(
      refillCycleOpensBy(subscription, 'America/New_York', new Date('2026-03-08T04:59:59.999Z'))
    ).toBe(false);
    expect(
      refillCycleOpensBy(subscription, 'America/New_York', new Date('2026-03-08T05:00:00.000Z'))
    ).toBe(true);
  });
});

describe('refillSubscriptionReminderDue', () => {
  const cycle = { dueAt: new Date('2028-03-01T12:34:56.789Z') };

  it.each([1, 3, 30])('opens inclusively with lead %i and closes exactly at due time', (lead) => {
    const due = cycle.dueAt.getTime();
    const opens = due - lead * 86_400_000;
    expect(refillSubscriptionReminderDue(cycle, lead, new Date(opens - 1))).toBe(false);
    expect(refillSubscriptionReminderDue(cycle, lead, new Date(opens))).toBe(true);
    expect(refillSubscriptionReminderDue(cycle, lead, new Date(due - 1))).toBe(true);
    expect(refillSubscriptionReminderDue(cycle, lead, new Date(due))).toBe(false);
    expect(refillSubscriptionReminderDue(cycle, lead, new Date(due + 1))).toBe(false);
  });

  it.each([0, -1])('has no send window with lead %i', (lead) => {
    const due = cycle.dueAt.getTime();
    for (const at of [due - 1, due, due + 1, due + 86_400_000]) {
      expect(refillSubscriptionReminderDue(cycle, lead, new Date(at))).toBe(false);
    }
  });
});

describe('refillSubscriptionReminder', () => {
  it('uses the local date as the only message parameter and keeps identity stable across zones', () => {
    const cycle = {
      id: 'synthetic-cycle',
      dueAt: new Date('2028-02-29T19:00:00.000Z'),
      medicine: 'synthetic medicine that must not be included',
    };
    const reminder = refillSubscriptionReminder(cycle, 'Asia/Karachi');
    expect(reminder).toEqual({
      dueDate: '2028-03-01',
      dedupeKey: 'refill-subscription:synthetic-cycle',
      template: 'refillReminder',
      parameters: ['2028-03-01'],
      sms: { kind: 'REFILL_REMINDER', dueDate: '2028-03-01' },
    });
    const utc = refillSubscriptionReminder(cycle, 'UTC');
    expect(utc.dueDate).toBe('2028-02-29');
    expect(utc.dedupeKey).toBe(reminder.dedupeKey);
    expect(refillSubscriptionReminder({ ...cycle, id: 'next-cycle' }, 'UTC').dedupeKey).not.toBe(
      reminder.dedupeKey
    );
  });
});

describe('refill cycle campaign keys', () => {
  it('creates a cycle-specific key recognized by the stock-hold guard', () => {
    const key = refillCycleCampaignKey('synthetic-cycle');
    expect(key).toBe('refill-cycle:synthetic-cycle');
    expect(isRefillCycleCampaignKey(key)).toBe(true);
    expect(refillCycleCampaignKey('next-cycle')).not.toBe(key);
  });

  it.each([
    null,
    undefined,
    '',
    'refill-cycle',
    'refill-subscription:cycle',
    'stock:refill-cycle:cycle',
  ])('does not classify %s as a refill cycle', (key) =>
    expect(isRefillCycleCampaignKey(key)).toBe(false)
  );
});
