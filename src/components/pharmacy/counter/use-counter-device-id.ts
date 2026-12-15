'use client';

import { useCallback, useSyncExternalStore } from 'react';

import { browserUuid } from '@/lib/browser-uuid';
import {
  enrolledCounterDeviceId,
  subscribeCounterEnrolment,
} from '@/lib/pharmacy/counter-device-store';

/**
 * A stable per-browser identifier for the drawer session and the counter label.
 *
 * The counter is a workspace page rather than an enrolled terminal, so there is
 * no device record to borrow. Receipt numbers come from one sequence per branch
 * (DEV-637), so this id never decides a number; it must still survive a reload so
 * the drawer session and the counter printed on the receipt stay the same.
 *
 * Read on demand rather than held in state: `localStorage` does not exist
 * during the server render, and mirroring it into React state would only add a
 * cascading render to reach the same value.
 */
export function counterDeviceId(scope?: { organizationId: string; branchId: string }): string {
  // DEV-957: once this computer is enrolled as a counter of this branch, its
  // drawer, receipt runway and offline document all use the enrolled device id.
  // An unenrolled browser (or another branch) keeps the per-browser id below.
  const enrolled = scope ? enrolledCounterDeviceId(scope) : null;
  if (enrolled) return enrolled;
  const key = 'devfathom.pharmacy.counter.device';
  const existing = window.localStorage.getItem(key);
  if (existing) return existing;
  const created = `counter-${browserUuid()}`;
  window.localStorage.setItem(key, created);
  return created;
}

/** `null` when storage is unavailable: the tender path reports that case itself. */
function readCounterDeviceId(scope?: { organizationId: string; branchId: string }): string | null {
  try {
    return counterDeviceId(scope);
  } catch {
    return null;
  }
}
/**
 * The device id as render-time state: `null` on the server render (there is no
 * storage), the stable browser id on the client. Lets the drawer status query
 * key on the device without a setState-in-effect round trip.
 */
export function useCounterDeviceId(scope: {
  organizationId: string;
  branchId: string;
}): string | null {
  const { organizationId, branchId } = scope;
  const read = useCallback(
    () => readCounterDeviceId({ organizationId, branchId }),
    [organizationId, branchId]
  );
  return useSyncExternalStore(subscribeCounterEnrolment, read, () => null);
}
