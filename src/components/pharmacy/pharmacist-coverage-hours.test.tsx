import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getUntypedClient } from '@trpc/client';
import { getMutationKey, getQueryKey } from '@trpc/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trpc } from '@/lib/trpc';
import { PharmacistCoverageHoursPanel } from './pharmacist-coverage-hours';

type Coverage = {
  branchId: string;
  timeZone: string;
  windows: { days: number[]; start: string; end: string }[];
  revision: number;
  liveSaleHoursCheck: boolean;
};

const mocks = {
  data: undefined as Coverage | undefined,
  refetch: vi.fn(),
  mutateAsync: vi.fn(),
};

const coverageKey = (branchId: string) =>
  getQueryKey(trpc.pharmacyOnboarding.pharmacistCoverage, { branchId }, 'query');

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false } },
  });
  const rpc = trpc.createClient({ links: [] });
  const transport = getUntypedClient(rpc);
  vi.spyOn(transport, 'query').mockImplementation((_path, input) => mocks.refetch(input));
  vi.spyOn(transport, 'mutation').mockImplementation((_path, input) => mocks.mutateAsync(input));
  if (mocks.data) client.setQueryData(coverageKey('branch-1'), mocks.data);
  const panel = (branchId: string) => (
    <trpc.Provider client={rpc} queryClient={client}>
      <QueryClientProvider client={client}>
        <PharmacistCoverageHoursPanel branchId={branchId} key={branchId} />
      </QueryClientProvider>
    </trpc.Provider>
  );
  const view = render(panel('branch-1'));
  const changeProvince = (branchId: string, pending?: Promise<void>) =>
    client
      .getMutationCache()
      .build(client, {
        mutationKey: getMutationKey(trpc.pharmacyOnboarding.setBranchProvince),
        mutationFn: async (input: { branchId: string; provinceCode: string }) => {
          await pending;
          return { ...input, changed: true };
        },
      })
      .execute({ branchId, provinceCode: 'PK-SD' });
  return { client, changeProvince, switchTo: (branchId: string) => view.rerender(panel(branchId)) };
}

const recorded: Coverage = {
  branchId: 'branch-1',
  timeZone: 'Asia/Karachi',
  windows: [{ days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' }],
  revision: 4,
  liveSaleHoursCheck: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.data = recorded;
  mocks.refetch.mockResolvedValue(recorded);
  mocks.mutateAsync.mockResolvedValue({});
});
afterEach(cleanup);

describe('PharmacistCoverageHoursPanel (DEV-846)', () => {
  it('refreshes only the changed branch’s rule status and preserves unsaved hours', async () => {
    const { changeProvince } = renderPanel();
    const start = screen.getByLabelText('From (HH:MM)');
    fireEvent.change(start, { target: { value: '10:00' } });
    await changeProvince('other-branch');
    expect(mocks.refetch).not.toHaveBeenCalled();
    await act(() => changeProvince('branch-1'));
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
    expect(start).toHaveValue('10:00');
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
  });

  it('replaces a pending first read and ignores its late result after a province save', async () => {
    const first = Promise.withResolvers<Coverage>();
    mocks.data = undefined;
    mocks.refetch.mockReturnValueOnce(first.promise);
    const { client, changeProvince } = renderPanel();
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
    await act(() => changeProvince('branch-1'));
    expect(mocks.refetch).toHaveBeenCalledTimes(2);
    expect(await screen.findByText('Hours check off')).toBeInTheDocument();
    await act(async () => first.resolve({ ...recorded, liveSaleHoursCheck: true }));
    expect(client.getQueryData(coverageKey('branch-1'))).toEqual(recorded);
    expect(screen.queryByText('Hours check on')).not.toBeInTheDocument();
  });

  it('invalidates the saved branch even when another branch is open at completion', async () => {
    mocks.data = { ...recorded, liveSaleHoursCheck: true };
    const { client, changeProvince, switchTo } = renderPanel();
    const other = { ...recorded, branchId: 'branch-2', liveSaleHoursCheck: true };
    client.setQueryData(coverageKey(other.branchId), other);
    const pending = Promise.withResolvers<void>();
    const save = changeProvince('branch-1', pending.promise);
    switchTo(other.branchId);
    await act(async () => {
      pending.resolve();
      await save;
    });
    expect(client.getQueryState(coverageKey('branch-1'))?.isInvalidated).toBe(true);
    expect(client.getQueryState(coverageKey(other.branchId))?.isInvalidated).toBe(false);
    expect(mocks.refetch).not.toHaveBeenCalled();
    switchTo('branch-1');
    expect(await screen.findByText('Hours check off')).toBeInTheDocument();
    expect(mocks.refetch).toHaveBeenCalledExactlyOnceWith({ branchId: 'branch-1' });
  });

  it('hides stale status on refresh failure and keeps the draft revision through retry', async () => {
    mocks.data = { ...recorded, liveSaleHoursCheck: true };
    mocks.refetch
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValue({ ...recorded, revision: 5 });
    const { changeProvince } = renderPanel();
    const start = screen.getByLabelText('From (HH:MM)');
    fireEvent.change(start, { target: { value: '10:00' } });
    await act(() => changeProvince('branch-1'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The coverage hours are unavailable.'
    );
    expect(screen.queryByText(/Hours check (on|off)/)).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        /published rules set their own presence hours|hours check for live sales is off/
      )
    ).not.toBeInTheDocument();
    expect(start).toHaveValue('10:00');
    expect(start).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Hours check off')).toBeInTheDocument();
    expect(start).toHaveValue('10:00');
    fireEvent.click(screen.getByRole('button', { name: 'Save coverage hours' }));
    await waitFor(() =>
      expect(mocks.mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          revision: 4,
          windows: [{ ...recorded.windows[0], start: '10:00' }],
        })
      )
    );
  });

  it('says the live-sale hours check is off and the per-sale pharmacist check still applies', () => {
    renderPanel();
    expect(screen.getByText('Hours check off')).toBeInTheDocument();
    expect(screen.getByText(/The hours check for live sales is off\./).textContent).toMatch(
      /stays off until the pharmacist adviser's Punjab and Sindh rules are confirmed.*refuse no sale.*still needs its pharmacist check/
    );
    expect(screen.getByText('Times are in Asia/Karachi.')).toBeInTheDocument();
  });

  it('shows the recorded window and saves an added one at the loaded revision', async () => {
    renderPanel();
    expect(screen.getByLabelText('From (HH:MM)')).toHaveValue('09:00');
    const save = screen.getByRole('button', { name: 'Save coverage hours' });
    expect(save).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Add window' }));
    const [, start] = screen.getAllByLabelText('From (HH:MM)');
    const [, end] = screen.getAllByLabelText('Until (HH:MM, 24:00 for midnight)');
    fireEvent.change(start!, { target: { value: '18:00' } });
    fireEvent.change(end!, { target: { value: '24:00' } });
    fireEvent.click(save);

    await waitFor(() =>
      expect(mocks.mutateAsync).toHaveBeenCalledExactlyOnceWith({
        branchId: 'branch-1',
        revision: 4,
        timeZone: 'Asia/Karachi',
        windows: [
          { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' },
          { days: [1, 2, 3, 4, 5, 6], start: '18:00', end: '24:00' },
        ],
      })
    );
    expect(await screen.findByText('Coverage hours saved.')).toBeInTheDocument();
  });

  it('sends a non-default stored time zone with the save', async () => {
    mocks.data = { ...recorded, timeZone: 'Asia/Dubai' };
    renderPanel();
    fireEvent.change(screen.getByLabelText('From (HH:MM)'), { target: { value: '10:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save coverage hours' }));
    await waitFor(() =>
      expect(mocks.mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({ timeZone: 'Asia/Dubai' })
      )
    );
  });

  it('keeps the whole panel disabled from the save until the refresh finishes', async () => {
    let finish!: (value: Coverage) => void;
    mocks.refetch.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    renderPanel();
    fireEvent.change(screen.getByLabelText('From (HH:MM)'), { target: { value: '10:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save coverage hours' }));
    await waitFor(() => expect(mocks.refetch).toHaveBeenCalled());
    expect(screen.getByLabelText('From (HH:MM)')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add window' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save coverage hours' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reload coverage hours' })).toBeDisabled();
    finish(recorded);
    await waitFor(() => expect(screen.getByLabelText('From (HH:MM)')).toBeEnabled());
  });

  it('keeps an overnight window, marks its end invalid and does not save', async () => {
    renderPanel();
    const end = screen.getByLabelText('Until (HH:MM, 24:00 for midnight)');
    fireEvent.change(end, { target: { value: '03:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save coverage hours' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Window 1: End must follow start. Split a shift past midnight into two windows.'
    );
    expect(end).toHaveValue('03:00');
    expect(end).toHaveAttribute('aria-invalid', 'true');
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
  });

  it('clears the record when the last window is removed', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Remove window 1' }));
    expect(screen.getByText(/No coverage hours are recorded/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save coverage hours' }));
    await waitFor(() =>
      expect(mocks.mutateAsync).toHaveBeenCalledWith({
        branchId: 'branch-1',
        revision: 4,
        timeZone: 'Asia/Karachi',
        windows: [],
      })
    );
    expect(await screen.findByText('Coverage hours cleared.')).toBeInTheDocument();
  });

  it('says sales follow the published rules when the rule set sets presence hours', () => {
    mocks.data = { ...recorded, liveSaleHoursCheck: true };
    renderPanel();
    expect(screen.getByText('Hours check on')).toBeInTheDocument();
    expect(
      screen.getByText(/checked against those, not against the hours recorded here/)
    ).toBeInTheDocument();
  });

  it('explains when the hours cannot be read, for example to a non-owner', async () => {
    mocks.data = undefined;
    mocks.refetch.mockRejectedValue(new Error('Unavailable'));
    renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The workspace owner records them for each branch.'
    );
    expect(screen.getByRole('button', { name: 'Save coverage hours' })).toBeDisabled();
  });
});
