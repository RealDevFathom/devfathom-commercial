import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { afterEach, expect, it, vi } from 'vitest';
import { trpc } from '@/lib/trpc';
import { VisualReports } from './visual-reports';

const period = { from: '2026-09-23', to: '2026-09-23' };
const prior = { from: '2026-09-22', to: '2026-09-22' };
const both = ['cashDay', 'cashDay.previous'];
const totals = {
  A: { current: -5000, previous: 2500 },
  AB: { current: -3750, previous: 1750 },
  B: { current: 1250, previous: -750 },
};
type Reply = keyof typeof totals | 'owner' | 'error' | 'denied';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function openCash(role: 'finance' | 'owner' = 'finance', monthly = false, hidden = false) {
  vi.useFakeTimers();
  const reads: string[] = [];
  const inputs: unknown[] = [];
  const pending = new Map<string, (reply: Reply) => void>();
  const queries = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, refetchOnWindowFocus: false } },
  });
  // Only the transport is simulated. Hold each refresh response independently.
  let opening = true;
  const client = trpc.createClient({
    links: [
      () =>
        ({ op }) =>
          observable((observer) => {
            const { chart, previous } = op.input as { chart: string; previous: boolean };
            const key = chart + (previous ? '.previous' : '');
            reads.push(key);
            inputs.push(op.input);
            function respond(reply: Reply) {
              if (reply === 'denied')
                return observer.error(
                  new TRPCClientError('Branch unavailable', {
                    result: {
                      error: {
                        code: -32003,
                        message: 'Branch unavailable',
                        data: { code: 'FORBIDDEN', httpStatus: 403, validation: null },
                      },
                    },
                  })
                );
              if (reply === 'error') return observer.error(new TRPCClientError('Unavailable'));
              const data = { rows: [], period: previous ? prior : period };
              if (monthly) {
                Object.assign(data, {
                  periodAnchor: '2026-09-23T12:00:00.000Z',
                  period: previous
                    ? { from: '2026-08-09', to: '2026-08-31' }
                    : { from: '2026-09-01', to: '2026-09-23' },
                });
              }
              if (reply !== 'owner') {
                Object.assign(data, {
                  financeScope: reply,
                  financeTotalMinor: totals[reply][previous ? 'previous' : 'current'],
                });
              }
              observer.next({ result: { data } });
              observer.complete();
            }
            if (role === 'owner') respond('owner');
            else if (opening) respond(monthly ? 'A' : 'AB');
            else pending.set(key, respond);
          }),
    ],
  });
  const { unmount } = render(
    <trpc.Provider client={client} queryClient={queries}>
      <QueryClientProvider client={queries}>
        <VisualReports
          initialReport="Cash and shifts"
          branches={[
            { id: 'a', name: 'A' },
            { id: 'b', name: 'B' },
          ]}
          currency="PKR"
          {...(monthly ? {} : { initialPeriod: period })}
          today={period.to}
          access={{ 'Cash and shifts': true }}
        />
      </QueryClientProvider>
    </trpc.Provider>
  );
  await advance(1);
  if (monthly) await advance(1);
  opening = false;
  if (role === 'finance') {
    expect(reads.slice().sort()).toEqual(both);
    if (!hidden) expect(screen.getByText(monthly ? 'PKR -50.00' : 'PKR -37.50')).toBeVisible();
    if (!hidden)
      expect(screen.getByText(monthly ? 'Down PKR 75.00' : 'Down PKR 55.00')).toBeVisible();
  }
  reads.length = 0;
  return {
    reads,
    inputs,
    pending,
    unmount,
    async reply(key: string, result: Reply) {
      pending.get(key)!(result);
      pending.delete(key);
      await advance(1);
    },
  };
}

it('refreshes assigned cash in place after 30 seconds without mixing scopes', async () => {
  const { reads, reply } = await openCash();
  await advance(29_998);
  expect(reads).toEqual([]);
  await advance(4);
  expect(reads.slice().sort()).toEqual(both);
  expect(screen.getByText(/Loading cash/i)).toBeVisible();
  expect(screen.queryByText(/PKR/)).toBeNull();

  await reply('cashDay', 'B');
  expect(screen.getByText('PKR 12.50')).toBeVisible();
  expect(screen.getByText('Comparison unavailable')).toBeVisible();
  await reply('cashDay.previous', 'B');
  expect(screen.getByText('Up PKR 20.00')).toBeVisible();
  expect(screen.queryByText(/37\.50|55\.00/)).toBeNull();

  await advance(30_002);
  expect(reads.slice(2).sort()).toEqual(both);
});

it('keeps cached figures hidden on failure despite a late prior response', async () => {
  const { reads, reply } = await openCash();
  await advance(30_002);
  expect(reads.slice().sort()).toEqual(both);
  await reply('cashDay', 'error');
  await reply('cashDay.previous', 'AB');
  expect(screen.getByRole('alert')).toHaveTextContent('This chart could not be loaded');
  expect(screen.queryByText(/PKR/)).toBeNull();
});

async function failedCashRefresh() {
  const { reads, reply } = await openCash();
  await advance(30_002);
  expect(reads.slice().sort()).toEqual(both);
  await reply('cashDay', 'error');
  await reply('cashDay.previous', 'error');
  expect(screen.getByRole('alert')).toHaveTextContent('This chart could not be loaded');
  expect(screen.queryByText(/PKR/)).toBeNull();
  reads.length = 0;
  return { reads, reply };
}

it('retries assigned cash and the failed comparison together after access returns', async () => {
  const { reads, reply } = await failedCashRefresh();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(1);
  expect(reads.slice().sort()).toEqual(both);
  expect(screen.queryByText(/PKR/)).toBeNull();

  await reply('cashDay.previous', 'B');
  expect(screen.queryByText(/PKR/)).toBeNull();
  await reply('cashDay', 'B');
  expect(screen.getByText('PKR 12.50')).toBeVisible();
  expect(screen.getByText('Up PKR 20.00')).toBeVisible();
  expect(screen.queryByText(/37\.50|55\.00|Retry comparison/)).toBeNull();
  expect(reads).toHaveLength(2);

  await advance(30_002);
  expect(reads.slice(2).sort()).toEqual(both);
});

it('retries assigned cash alone when comparison is switched off after failure', async () => {
  const { reads, reply } = await failedCashRefresh();
  fireEvent.click(screen.getByRole('switch'));
  expect(screen.getByRole('switch')).not.toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(1);
  expect(reads).toEqual(['cashDay']);
  expect(screen.queryByText(/PKR/)).toBeNull();
  await reply('cashDay', 'B');
  expect(screen.getByText('PKR 12.50')).toBeVisible();
  expect(screen.queryByText(/Up PKR|Down PKR|Comparison unavailable|Retry comparison/)).toBeNull();
  expect(reads).toEqual(['cashDay']);
});

it('refreshes only current cash with comparison switched off', async () => {
  const { reads, reply } = await openCash();
  const start = Date.now();
  const until = (ms: number) => advance(start + ms - Date.now());

  await until(29_000);
  fireEvent.click(screen.getByRole('switch'));
  expect(screen.getByRole('switch')).not.toBeChecked();
  expect(reads).toEqual([]);
  await until(30_002);
  expect(reads).toEqual(['cashDay']);
  await reply('cashDay', 'B');
  expect(screen.getByText('PKR 12.50')).toBeVisible();
  expect(screen.queryByText(/Up PKR|Down PKR|Comparison unavailable/)).toBeNull();

  await until(45_000);
  expect(reads).toEqual(['cashDay']);
  fireEvent.click(screen.getByRole('switch'));
  expect(screen.getByRole('switch')).toBeChecked();
  await advance(1);
  // Re-enabling a stale comparison can trigger an immediate prior read.
  if (reads.length > 1) {
    expect(reads.slice(1)).toEqual(['cashDay.previous']);
    await reply('cashDay.previous', 'B');
  }
  const count = reads.length;
  await until(59_998);
  expect(reads).toHaveLength(count);
  await until(60_002);
  expect(reads.slice(count).sort()).toEqual(both);
  await reply('cashDay', 'B');
  await reply('cashDay.previous', 'B');
  expect(screen.getByText('Up PKR 20.00')).toBeVisible();
});

it('skips hidden intervals, rechecks on return and stops on unmount', async () => {
  const { reads, reply, unmount } = await openCash();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange', { bubbles: true }));
  await advance(60_002);
  expect(reads).toEqual([]);

  visibility.mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange', { bubbles: true }));
  await advance(2);
  expect(reads.slice().sort()).toEqual(both);
  await reply('cashDay', 'B');
  await reply('cashDay.previous', 'B');
  expect(screen.getByText('Up PKR 20.00')).toBeVisible();
  unmount();
  await advance(60_002);
  expect(reads).toHaveLength(2);
});

it('does not poll ordinary owner cash or sales charts', async () => {
  const { reads } = await openCash('owner');
  await advance(2);
  expect(screen.getByText('Closed shift variance')).toBeVisible();
  const cashCount = reads.length;
  await advance(60_002);
  expect(reads).toHaveLength(cashCount);
  fireEvent.click(screen.getByRole('button', { name: 'Sales' }));
  await advance(2);
  expect(screen.getByText('Total sales')).toBeVisible();
  const salesCount = reads.length;
  await advance(60_002);
  expect(reads).toHaveLength(salesCount);
});

it('ignores an obsolete current total that arrives after the next refresh', async () => {
  const { reads, pending, reply } = await openCash();
  await advance(30_002);
  expect(reads.slice().sort()).toEqual(both);
  const obsoleteCurrent = pending.get('cashDay')!;
  await reply('cashDay.previous', 'AB');

  await advance(30_002);
  expect(reads.slice(2).sort()).toEqual(both);
  await reply('cashDay', 'B');
  await reply('cashDay.previous', 'B');
  expect(screen.getByText('PKR 12.50')).toBeVisible();
  expect(screen.getByText('Up PKR 20.00')).toBeVisible();

  obsoleteCurrent('AB');
  await advance(1);
  expect(screen.getByText('PKR 12.50')).toBeVisible();
  expect(screen.getByText('Up PKR 20.00')).toBeVisible();
  expect(screen.queryByText(/37\.50|55\.00/)).toBeNull();
});

function expectMonthInputs(inputs: unknown[]) {
  for (const input of inputs) {
    expect(input).toMatchObject({
      chart: 'cashDay',
      preset: 'month',
      previous: expect.any(Boolean),
    });
    expect(input).not.toHaveProperty('periodAnchor');
    expect(input).not.toHaveProperty('custom');
  }
}

it('recovers monthly assigned cash and refreshes each period once without anchors', async () => {
  const { reads, inputs, reply } = await openCash('finance', true);
  expectMonthInputs(inputs);
  await advance(30_002);
  expect(reads.slice().sort()).toEqual(both);
  await reply('cashDay', 'error');
  await reply('cashDay.previous', 'error');
  expect(screen.getByRole('alert')).toHaveTextContent('This chart could not be loaded');
  expect(screen.queryByText(/PKR/)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(1);
  expect(screen.queryByText(/PKR/)).toBeNull();
  await reply('cashDay', 'B');
  expect(reads.slice(2).sort()).toEqual(both);
  expect(screen.getByText('PKR 12.50')).toBeVisible();
  expect(screen.getByText('Comparison unavailable')).toBeVisible();
  await reply('cashDay.previous', 'B');
  expect(screen.getByText('Up PKR 20.00')).toBeVisible();
  expect(screen.queryByText(/50\.00|75\.00|Retry comparison/)).toBeNull();
  expect(reads).toHaveLength(4);

  // A fast prior response must survive the current total being withheld during refresh.
  await advance(30_002);
  expect(reads.slice(4).sort()).toEqual(both);
  await reply('cashDay.previous', 'B');
  expect(screen.queryByText(/PKR/)).toBeNull();
  await reply('cashDay', 'B');
  await advance(1);
  expectMonthInputs(inputs);
  expect(reads.slice(4).sort()).toEqual(both);
  expect(screen.getByText('PKR 12.50')).toBeVisible();
  expect(screen.getByText('Up PKR 20.00')).toBeVisible();
});

it('refreshes only current monthly assigned cash with comparison off', async () => {
  const { reads, inputs, reply } = await openCash('finance', true);
  fireEvent.click(screen.getByRole('switch'));
  expect(screen.getByRole('switch')).not.toBeChecked();
  await advance(30_002);
  expect(reads).toEqual(['cashDay']);
  expect(screen.queryByText(/PKR/)).toBeNull();
  await reply('cashDay', 'B');
  expectMonthInputs(inputs);
  expect(reads).toEqual(['cashDay']);
  expect(screen.getByText('PKR 12.50')).toBeVisible();
  expect(screen.queryByText(/Up PKR|Down PKR|Comparison unavailable|Retry comparison/)).toBeNull();
});

it('conceals old cash before the first resumed render and waits for new permissions', async () => {
  const { reads, reply } = await openCash();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange', { bubbles: true }));
  visibility.mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange', { bubbles: true }));
  // Do not give the query client a notification tick to remove the old DOM.
  expect(screen.queryByText(/PKR/)).toBeNull();
  await advance(2);
  expect(reads.slice().sort()).toEqual(both);
  await reply('cashDay.previous', 'B');
  expect(screen.queryByText(/PKR/)).toBeNull();
  await reply('cashDay', 'B');
  expect(screen.getByText('PKR 12.50')).toBeVisible();
});

it('clears on denial and ignores an older successful response after the denial', async () => {
  const { reads, pending, reply } = await openCash();
  await advance(30_000);
  expect(reads.slice().sort()).toEqual(both);
  const previousRequest = pending.get('cashDay')!;
  await advance(30_000);
  expect(reads).toHaveLength(4);
  await reply('cashDay', 'denied');
  expect(screen.getByRole('alert')).toHaveTextContent('This chart could not be loaded');
  expect(screen.queryByText(/PKR/)).toBeNull();
  previousRequest('AB');
  await reply('cashDay.previous', 'AB');
  expect(screen.queryByText(/PKR/)).toBeNull();
  expect(screen.getByRole('alert')).toBeVisible();
});

it('withholds the current total too if permission is denied on the comparison', async () => {
  const { reply } = await openCash();
  await advance(30_002);
  await reply('cashDay', 'A');
  expect(screen.getByText('PKR -50.00')).toBeVisible();
  await reply('cashDay.previous', 'denied');
  expect(screen.queryByText(/PKR/)).toBeNull();
  expect(screen.getByRole('alert')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(1);
  expect(screen.queryByText(/PKR/)).toBeNull();
  await reply('cashDay.previous', 'B');
  await reply('cashDay', 'B');
  expect(screen.getByText('PKR 12.50')).toBeVisible();
});

it('does not expose a refused total when comparison is switched off', async () => {
  const { reply } = await openCash('finance', true);
  await advance(30_002);
  await reply('cashDay', 'A');
  await reply('cashDay.previous', 'denied');
  expect(screen.queryByText(/PKR/)).toBeNull();
  fireEvent.click(screen.getByRole('switch'));
  expect(screen.queryByText(/PKR/)).toBeNull();
});

it('waits for revalidation if the first total arrived while hidden', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const { reads, reply } = await openCash('finance', false, true);
  expect(screen.queryByText(/PKR/)).toBeNull();
  visibility.mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange', { bubbles: true }));
  await advance(2);
  expect(reads.slice().sort()).toEqual(both);
  expect(screen.queryByText(/PKR/)).toBeNull();
  await reply('cashDay', 'B');
  expect(screen.getByText('PKR 12.50')).toBeVisible();
});

it('hides the current figure when an in-flight comparison is denied after switching it off', async () => {
  const { reply } = await openCash();
  await advance(30_002);
  await reply('cashDay', 'A');
  fireEvent.click(screen.getByRole('switch'));
  await reply('cashDay.previous', 'denied');
  expect(screen.queryByText(/PKR/)).toBeNull();
  expect(screen.getByRole('alert')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(1);
  await reply('cashDay', 'B');
  expect(screen.getByText('PKR 12.50')).toBeVisible();
});

it('awaits the comparison retry when the refreshed current figure succeeds first', async () => {
  const { reply } = await openCash();
  await advance(30_002);
  await reply('cashDay', 'A');
  await reply('cashDay.previous', 'denied');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(1);
  await reply('cashDay', 'B');
  expect(screen.queryByText(/PKR/)).toBeNull();
  await reply('cashDay.previous', 'B');
  expect(screen.getByText('PKR 12.50')).toBeVisible();
  expect(screen.getByText('Up PKR 20.00')).toBeVisible();
});

it.each([true, false])(
  'recovers from both periods being denied with comparison enabled = %s',
  async (compare) => {
    const { reads, reply } = await openCash('finance', true);
    await advance(30_002);
    await reply('cashDay', 'denied');
    await reply('cashDay.previous', 'denied');
    if (!compare) fireEvent.click(screen.getByRole('switch'));
    expect(screen.queryByText(/PKR/)).toBeNull();
    reads.length = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await advance(1);
    expect(reads.slice().sort()).toEqual(compare ? both : ['cashDay']);
    await reply('cashDay', 'B');
    if (compare) {
      expect(screen.queryByText(/PKR/)).toBeNull();
      await reply('cashDay.previous', 'B');
      expect(screen.getByText('Up PKR 20.00')).toBeVisible();
    }
    expect(screen.getByText('PKR 12.50')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  }
);

it('requires a fresh retry after hiding the page while permission is being rechecked', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const { reply } = await openCash();
  await advance(30_002);
  await reply('cashDay', 'A');
  await reply('cashDay.previous', 'denied');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(1);
  await reply('cashDay', 'A');
  visibility.mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange', { bubbles: true }));
  visibility.mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange', { bubbles: true }));
  await reply('cashDay.previous', 'A');
  expect(screen.queryByText(/PKR/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(1);
  await reply('cashDay.previous', 'B');
  await reply('cashDay', 'B');
  expect(screen.getByText('PKR 12.50')).toBeVisible();
  expect(screen.getByText('Up PKR 20.00')).toBeVisible();
});

it('recovers when a current refresh failed while the page was hidden', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const { reply } = await openCash();
  fireEvent.click(screen.getByRole('switch'));
  await advance(30_002);
  visibility.mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange', { bubbles: true }));
  await reply('cashDay', 'error');
  visibility.mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange', { bubbles: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(1);
  await reply('cashDay', 'B');
  expect(screen.getByText('PKR 12.50')).toBeVisible();
});
