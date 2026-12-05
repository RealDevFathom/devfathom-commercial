import { describe, expect, it } from 'vitest';

import { isNoStaffProfile } from '@/components/pharmacy/sop/sop-model';
import {
  assertPharmacySopEscalationDelay,
  PharmacySopEscalationError,
} from './sop-overdue-escalation';
import {
  PHARMACY_SOP_CHANGED_MESSAGE,
  PHARMACY_SOP_ESCALATION_DELAY,
  PHARMACY_SOP_NO_STAFF_PROFILE_MESSAGE,
  PHARMACY_SOP_SCHEDULE_LIMITS,
} from './sop-shared';

describe('shared pharmacy SOP contracts', () => {
  it('caps both the schedule window and grace period at one day in minutes', () => {
    expect(PHARMACY_SOP_SCHEDULE_LIMITS.windowMinutes).toBe(24 * 60);
    expect(PHARMACY_SOP_SCHEDULE_LIMITS.graceMinutes).toBe(24 * 60);
  });

  it('defaults overdue escalation to 30 minutes and permits an immediate or one-day delay', () => {
    expect(PHARMACY_SOP_ESCALATION_DELAY).toEqual({
      defaultMinutes: 30,
      minMinutes: 0,
      maxMinutes: 1440,
    });

    for (const minutes of [0, 30, 1440]) {
      expect(() => assertPharmacySopEscalationDelay(minutes)).not.toThrow();
    }
  });

  it.each([-1, 0.5, 1439.5, 1441, NaN, Infinity])(
    'refuses escalation delay %s without rounding',
    (minutes) => {
      expect(() => assertPharmacySopEscalationDelay(minutes)).toThrow(PharmacySopEscalationError);
    }
  );

  it('keeps the stale-procedure refresh wording shared by the router and upload route', () => {
    expect(PHARMACY_SOP_CHANGED_MESSAGE).toBe(
      'This procedure has changed since you opened it. Refresh to see its current state.'
    );
  });

  it('lets the workspace distinguish a missing branch profile from other refusals', () => {
    const message =
      'Set up your procedures profile at this branch before taking part in procedures.';
    const precondition = { code: 'PRECONDITION_FAILED' };
    expect(PHARMACY_SOP_NO_STAFF_PROFILE_MESSAGE).toBe(message);
    expect(isNoStaffProfile({ message, data: precondition })).toBe(true);
    expect(isNoStaffProfile({ message: '', data: precondition })).toBe(false);
    expect(isNoStaffProfile({ message: PHARMACY_SOP_CHANGED_MESSAGE, data: precondition })).toBe(
      false
    );
    expect(isNoStaffProfile({ message, data: { code: 'FORBIDDEN' } })).toBe(false);
  });
});
