'use client';

import { useEffect, useState } from 'react';

import {
  startReceiptLeaseRenewal,
  type LeaseRenewalResult,
  type PharmacyCounterRuntime,
} from '@/lib/pharmacy/counter-offline-runtime';
import { reserveCounterReceipts } from '@/lib/pharmacy/counter-offline-transport';

/**
 * DEV-767: while an offline counter is established, keep its receipt-number runway
 * topped up in the background (now, every interval, and on reconnect) so a cashier
 * is never stopped mid-shift by an exhausted lease. Stops when the counter closes,
 * the session changes or the component unmounts. Returns the latest attempt.
 * DEV-957 passes only the session token. The browser supplies its HttpOnly cookie.
 */
export function useReceiptLeaseRenewal(
  runtime: Pick<PharmacyCounterRuntime, 'renewReceiptLeases'> | null,
  credentials: { sessionToken: string } | null,
  { intervalMs }: { intervalMs?: number } = {}
): LeaseRenewalResult | null {
  const [latest, setLatest] = useState<{
    runtime: NonNullable<typeof runtime>;
    sessionToken: string;
    result: LeaseRenewalResult;
  } | null>(null);
  const sessionToken = credentials?.sessionToken ?? null;
  useEffect(() => {
    if (!runtime || !sessionToken) return;
    return startReceiptLeaseRenewal(runtime, (size) => reserveCounterReceipts(sessionToken, size), {
      intervalMs,
      onResult: (result) =>
        setLatest((previous) =>
          previous?.runtime === runtime &&
          previous.sessionToken === sessionToken &&
          previous.result.status === result.status &&
          previous.result.remaining === result.remaining
            ? previous
            : { runtime, sessionToken, result }
        ),
    });
  }, [runtime, sessionToken, intervalMs]);
  return latest?.runtime === runtime && latest.sessionToken === sessionToken ? latest.result : null;
}
