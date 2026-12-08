import { describe, expect, it } from 'vitest';
import {
  PROVIDER_REFUND_MAX_BOOK_AGE_MS,
  PROVIDER_REFUND_MAX_BOOK_ATTEMPTS,
  PROVIDER_REFUND_MAX_STATUS_CHECKS,
  PROVIDER_REFUND_STALE_AFTER_MS,
  PROVIDER_REFUND_STATUSES,
  canMoveProviderRefund,
  isSettledProviderRefund,
  recoveryAction,
  type RecoverableAttempt,
} from './provider-refund-state';

const now = new Date('2026-12-08T10:00:00Z');
const old = new Date(now.getTime() - PROVIDER_REFUND_STALE_AFTER_MS - 1);
const attempt = (extra: Partial<RecoverableAttempt> = {}): RecoverableAttempt => ({
  status: 'UNKNOWN',
  sentAt: old,
  providerRef: null,
  statusChecks: 0,
  updatedAt: old,
  ...extra,
});

describe('DEV-1073 provider refund lifecycle', () => {
  it('only moves forward', () => {
    expect(canMoveProviderRefund('PENDING', 'APPROVED')).toBe(true);
    expect(canMoveProviderRefund('PENDING', 'DECLINED')).toBe(true);
    expect(canMoveProviderRefund('PENDING', 'UNKNOWN')).toBe(true);
    expect(canMoveProviderRefund('UNKNOWN', 'APPROVED')).toBe(true);
    expect(canMoveProviderRefund('UNKNOWN', 'DECLINED')).toBe(true);
    expect(canMoveProviderRefund('UNKNOWN', 'NEEDS_REVIEW')).toBe(true);
    expect(canMoveProviderRefund('NEEDS_REVIEW', 'APPROVED')).toBe(true);
    expect(canMoveProviderRefund('UNKNOWN', 'PENDING')).toBe(false);
    expect(canMoveProviderRefund('NEEDS_REVIEW', 'UNKNOWN')).toBe(false);
  });

  it('never leaves a settled state', () => {
    for (const settled of ['APPROVED', 'DECLINED'] as const) {
      expect(isSettledProviderRefund(settled)).toBe(true);
      for (const to of PROVIDER_REFUND_STATUSES)
        expect(canMoveProviderRefund(settled, to), `${settled} to ${to}`).toBe(false);
    }
    expect(isSettledProviderRefund('UNKNOWN')).toBe(false);
  });

  it('waits until an attempt is old enough', () => {
    const fresh = attempt({ updatedAt: new Date(now.getTime() - 1000) });
    expect(recoveryAction(fresh, { now, adapterCanAnswer: true })).toBe('NONE');
    expect(recoveryAction(fresh, { now, adapterCanAnswer: true, staleAfterMs: 0 })).toBe(
      'ASK_PROVIDER'
    );
  });

  it('leaves settled attempts and attempts waiting for a person alone', () => {
    for (const status of ['APPROVED', 'DECLINED', 'NEEDS_REVIEW'] as const)
      expect(recoveryAction(attempt({ status }), { now, adapterCanAnswer: true })).toBe('NONE');
  });

  it('closes an attempt that was never sent, because the provider was never called', () => {
    expect(
      recoveryAction(attempt({ status: 'PENDING', sentAt: null }), {
        now,
        adapterCanAnswer: false,
      })
    ).toBe('CLOSE_UNSENT');
  });

  it('books straight away when the provider reference is already known', () => {
    expect(
      recoveryAction(attempt({ providerRef: 'ref-1' }), { now, adapterCanAnswer: false })
    ).toBe('BOOK_KNOWN_REF');
  });

  it('asks the provider only when its adapter can answer', () => {
    expect(recoveryAction(attempt(), { now, adapterCanAnswer: true })).toBe('ASK_PROVIDER');
    expect(recoveryAction(attempt({ status: 'PENDING' }), { now, adapterCanAnswer: true })).toBe(
      'ASK_PROVIDER'
    );
    expect(recoveryAction(attempt(), { now, adapterCanAnswer: false })).toBe('NEEDS_REVIEW');
  });

  it('hands over to a person after too many unanswered checks', () => {
    expect(
      recoveryAction(attempt({ statusChecks: PROVIDER_REFUND_MAX_STATUS_CHECKS }), {
        now,
        adapterCanAnswer: true,
      })
    ).toBe('NEEDS_REVIEW');
  });

  it('stops booking an approval after too many failed tries or too long, and hands it to a person', () => {
    const known = { providerRef: 'ref-1' };
    expect(
      recoveryAction(attempt({ ...known, bookAttempts: 1 }), { now, adapterCanAnswer: false })
    ).toBe('BOOK_KNOWN_REF');
    expect(
      recoveryAction(attempt({ ...known, bookAttempts: PROVIDER_REFUND_MAX_BOOK_ATTEMPTS }), {
        now,
        adapterCanAnswer: false,
      })
    ).toBe('NEEDS_REVIEW');
    expect(
      recoveryAction(
        attempt({ ...known, createdAt: new Date(now.getTime() - PROVIDER_REFUND_MAX_BOOK_AGE_MS) }),
        { now, adapterCanAnswer: true }
      )
    ).toBe('NEEDS_REVIEW');
  });
});
