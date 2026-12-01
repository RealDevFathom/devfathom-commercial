/**
 * DEV-767: the counter keeps its offline receipt runway topped up in the
 * background, through the cashier's own terminal transport, so an exhausted
 * lease never stops a sale mid-shift.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMemoryDriver } from '@/lib/retail-terminal/local-store';
import { PharmacyCounterRuntime } from '@/lib/pharmacy/counter-offline-runtime';

import { reserveCounterReceipts } from '@/lib/pharmacy/counter-offline-transport';

import { useReceiptLeaseRenewal } from './use-receipt-lease-renewal';

const SCOPE = { organizationId: 'org_a', branchId: 'branch_a', deviceId: 'counter_1' };
const SESSION = { sessionToken: 'payload.mac' };
const BLOCK = {
  id: 'lease_2',
  deviceId: SCOPE.deviceId,
  blockStart: 1_000,
  blockEnd: 1_099,
  nextNumber: 1_000,
};

/** A counter down to its last three reserved numbers. */
async function lowCounter() {
  const runtime = new PharmacyCounterRuntime(
    SCOPE,
    createMemoryDriver(),
    { verify: () => false },
    'public-key'
  );
  await runtime.adoptLeases([
    { leaseId: 'lease_1', blockStart: 900, blockEnd: 902, nextNumber: 900 },
  ]);
  return runtime;
}

function answer(status: number, body: unknown) {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetchImpl);
  return fetchImpl;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('DEV-767 receipt lease transport', () => {
  it("asks the lease endpoint for this terminal's block with its own credentials", async () => {
    const fetchImpl = answer(200, BLOCK);
    await expect(reserveCounterReceipts(SESSION.sessionToken, 100)).resolves.toEqual(BLOCK);
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      '/api/pharmacy/counter/lease',
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-terminal-session': SESSION.sessionToken },
        body: JSON.stringify({ size: 100 }),
      })
    );
  });

  it('throws on a refusal so the runtime keeps the blocks it holds', async () => {
    answer(403, { error: 'branch_forbidden' });
    await expect(reserveCounterReceipts(SESSION.sessionToken, 100)).rejects.toMatchObject({
      status: 403,
      code: 'branch_forbidden',
    });
  });
});

describe('DEV-767 useReceiptLeaseRenewal', () => {
  it('renews a low runway in the background once the counter is established', async () => {
    const runtime = await lowCounter();
    const fetchImpl = answer(200, BLOCK);
    const { result } = renderHook(() => useReceiptLeaseRenewal(runtime, SESSION));
    await waitFor(() => expect(result.current).toEqual({ status: 'RENEWED', remaining: 103 }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(runtime.snapshot().queue?.leases.map((lease) => lease.leaseId)).toEqual([
      'lease_1',
      'lease_2',
    ]);
  });

  it('reports a refused renewal and keeps the held block', async () => {
    const runtime = await lowCounter();
    const before = runtime.snapshot().queue?.leases;
    answer(403, { error: 'forbidden' });
    const { result } = renderHook(() => useReceiptLeaseRenewal(runtime, SESSION));
    await waitFor(() => expect(result.current).toEqual({ status: 'FAILED', remaining: 3 }));
    expect(runtime.snapshot().queue?.leases).toEqual(before);
  });

  it('does nothing until the counter has an established terminal session', async () => {
    const runtime = await lowCounter();
    const fetchImpl = answer(200, BLOCK);
    const { result, rerender } = renderHook(
      ({ ready }: { ready: boolean }) =>
        useReceiptLeaseRenewal(ready ? runtime : null, ready ? SESSION : null),
      { initialProps: { ready: false } }
    );
    await act(async () => {});
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
    rerender({ ready: true });
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
  });

  it('re-checks on every interval and stops when the counter closes', async () => {
    vi.useFakeTimers();
    const renewReceiptLeases = vi.fn(async () => ({
      status: 'SUFFICIENT' as const,
      remaining: 50,
    }));
    const runtime = { renewReceiptLeases };
    const { unmount } = renderHook(() =>
      useReceiptLeaseRenewal(runtime, SESSION, { intervalMs: 1_000 })
    );
    expect(renewReceiptLeases).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(renewReceiptLeases).toHaveBeenCalledTimes(2);
    unmount();
    vi.advanceTimersByTime(5_000);
    window.dispatchEvent(new Event('online'));
    expect(renewReceiptLeases).toHaveBeenCalledTimes(2);
  });

  it('keeps the same result object until the status or remaining count changes', async () => {
    vi.useFakeTimers();
    const renewReceiptLeases = vi.fn(async () => ({
      status: 'SUFFICIENT' as const,
      remaining: 50,
    }));
    const runtime = { renewReceiptLeases };
    const { result } = renderHook(() =>
      useReceiptLeaseRenewal(runtime, SESSION, { intervalMs: 1_000 })
    );
    await act(async () => {});
    const first = result.current;
    expect(first).toEqual({ status: 'SUFFICIENT', remaining: 50 });

    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(renewReceiptLeases).toHaveBeenCalledTimes(2);
    expect(result.current).toBe(first);

    renewReceiptLeases.mockResolvedValueOnce({ status: 'SUFFICIENT', remaining: 49 });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(result.current).not.toBe(first);
    expect(result.current).toEqual({ status: 'SUFFICIENT', remaining: 49 });
  });
});
