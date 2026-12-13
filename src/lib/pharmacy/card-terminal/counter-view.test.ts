import { describe, expect, it } from 'vitest';
import { PharmacyCardTerminalAttemptStatus } from '@/generated/prisma/enums';
import { cardTerminalCounterView, type CardTerminalCounterView } from './counter-view';

type Attempt = Parameters<typeof cardTerminalCounterView>[0];
const attempt: Attempt = {
  attemptKey: 'synthetic-attempt',
  status: 'APPROVED',
  amountMinor: 12345,
  currency: 'PKR',
  statusChecks: 2,
  cardBrand: 'VISA',
  cardLast4: '0007',
  declineCode: null,
  reviewReason: 'No terminal response',
  providerRef: 'synthetic-charge-ref',
};

const phases = {
  CREATED: ['SENDING', true, true],
  SENT: ['PENDING', true, true],
  UNKNOWN: ['UNKNOWN', true, true],
  APPROVED: ['RECORDING', true, true],
  SETTLED: ['PAID', false, false],
  DECLINED: ['DECLINED', false, false],
  ABANDONED: ['NOT_SENT', false, false],
  MANUAL_REVIEW: ['MANUAL_REVIEW', true, false],
  LATE_APPROVAL_REVIEW: ['MANUAL_REVIEW', true, false],
  REVERSED: ['REVERSED', false, false],
} satisfies Record<Attempt['status'], [CardTerminalCounterView['phase'], boolean, boolean]>;

describe('cardTerminalCounterView', () => {
  it.each(Object.values(PharmacyCardTerminalAttemptStatus))(
    'maps %s to its phase, hold and recovery affordance',
    (status) => {
      const [phase, open, canCheckStatus] = phases[status];
      expect(cardTerminalCounterView({ ...attempt, status })).toMatchObject({
        phase,
        open,
        canCheckStatus,
        reviewReason:
          status === 'MANUAL_REVIEW' || status === 'LATE_APPROVAL_REVIEW'
            ? attempt.reviewReason
            : null,
      });
    }
  );

  it('returns only client-safe fields and represents the provider reference as a boolean', () => {
    const row = {
      ...attempt,
      terminalId: 'synthetic-terminal',
      deviceId: 'synthetic-device',
      approvalCode: 'synthetic-approval',
      resolutionRef: 'synthetic-slip',
      resolvedById: 'synthetic-operator',
    };
    expect(cardTerminalCounterView(row)).toStrictEqual({
      attemptKey: 'synthetic-attempt',
      phase: 'RECORDING',
      amountMinor: 12345,
      currency: 'PKR',
      open: true,
      canCheckStatus: true,
      statusChecks: 2,
      cardBrand: 'VISA',
      cardLast4: '0007',
      declineCode: null,
      reviewReason: null,
      chargeReported: true,
    });
  });

  it('preserves absent evidence and a zero status check count', () => {
    expect(
      cardTerminalCounterView({
        ...attempt,
        status: 'DECLINED',
        providerRef: null,
        cardBrand: null,
        cardLast4: null,
        declineCode: 'NOT_APPROVED',
        statusChecks: 0,
      })
    ).toMatchObject({
      phase: 'DECLINED',
      chargeReported: false,
      cardBrand: null,
      cardLast4: null,
      declineCode: 'NOT_APPROVED',
      statusChecks: 0,
    });
  });

  it.each([0, -1, 1, 2147483647])(
    'projects amount %d without rounding or validating it',
    (amountMinor) => {
      // The view is a projection, not the charge-validation boundary.
      expect(cardTerminalCounterView({ ...attempt, amountMinor }).amountMinor).toBe(amountMinor);
    }
  );

  it('does not coerce an empty reference into null at the projection boundary', () => {
    // Persisted references cannot be empty. Presence here is deliberately a null check.
    expect(cardTerminalCounterView({ ...attempt, providerRef: '' }).chargeReported).toBe(true);
  });

  it('preserves the longest persisted attempt key and maximum check count', () => {
    const attemptKey = 'x'.repeat(128);
    expect(
      cardTerminalCounterView({ ...attempt, attemptKey, statusChecks: 2147483647 })
    ).toMatchObject({
      attemptKey,
      statusChecks: 2147483647,
    });
  });
});
