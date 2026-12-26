import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
import { GrowthEntries } from './growth-entries';
afterEach(cleanup);
it('shows honest empty list and source limitation', () => {
  render(
    <GrowthEntries
      branchId="b"
      entries={{ status: 'AVAILABLE', items: [], truncated: false }}
      onGenerate={vi.fn()}
    />
  );
  expect(screen.getByText('No saved insights for this branch.')).toBeTruthy();
  expect(screen.getByText(/Unsupported or sparse evidence/)).toBeTruthy();
});
it('does not offer generation when denied', () => {
  render(<GrowthEntries branchId="b" entries={{ status: 'DENIED' }} onGenerate={vi.fn()} />);
  expect(screen.getByText(/do not have access/)).toBeTruthy();
  expect(screen.queryByText('Generate insight')).toBeNull();
});
it('lists scoped saved-result links', () => {
  render(
    <GrowthEntries
      branchId="b"
      entries={{
        status: 'AVAILABLE',
        items: [{ id: 'i', status: 'UNAVAILABLE', createdAt: '2026-10-07' }],
        truncated: true,
      }}
      onGenerate={vi.fn()}
    />
  );
  expect(screen.getByRole('link').getAttribute('href')).toBe(
    '/restaurant/growth?branch=b&insight=i'
  );
  expect(screen.getByText(/latest 20/)).toBeTruthy();
});
it('retains same request after unknown write response', async () => {
  const generate = vi.fn().mockRejectedValue(Error('unknown'));
  render(
    <GrowthEntries
      branchId="b"
      entries={{ status: 'AVAILABLE', items: [], truncated: false }}
      onGenerate={generate}
    />
  );
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-10-01' } });
  fireEvent.change(screen.getByLabelText('Through'), { target: { value: '2026-10-01' } });
  fireEvent.submit(screen.getByText('Generate insight').closest('form')!);
  await screen.findByRole('alert');
  fireEvent.submit(screen.getByText('Reconcile saved request').closest('form')!);
  await waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
  expect(generate.mock.calls[0]).toEqual(generate.mock.calls[1]);
});

it('opens the persisted result after a normal valid form submission', async () => {
  const generate = vi.fn().mockResolvedValue({ insightId: 'saved-result', status: 'UNAVAILABLE' });
  render(
    <GrowthEntries
      branchId="b"
      entries={{ status: 'AVAILABLE', items: [], truncated: false }}
      onGenerate={generate}
    />
  );
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-10-01' } });
  fireEvent.change(screen.getByLabelText('Through'), { target: { value: '2026-10-02' } });
  fireEvent.click(screen.getByRole('button', { name: 'Generate insight' }));
  await waitFor(() =>
    expect(router.push).toHaveBeenCalledWith('/restaurant/growth?branch=b&insight=saved-result')
  );
  expect(generate).toHaveBeenCalledTimes(1);
});

it('uses the workspace clock for a saved instant and translates status labels', () => {
  render(
    <GrowthEntries
      branchId="b"
      entries={{
        status: 'AVAILABLE',
        locale: 'en',
        timeZone: 'Asia/Karachi',
        items: [{ id: 's', status: 'READY', createdAt: '2026-11-02T20:00:00Z' }],
        truncated: false,
      }}
      onGenerate={vi.fn()}
    />
  );
  expect(screen.getByRole('link')).toHaveTextContent('3 Nov 2026, 1:00 AM PKT · Ready to review');
});

it.each(['2026-09-30', '2026-11-15'])(
  'rejects an invalid period ending %s and accepts a 45-day correction',
  async (to) => {
    const generate = vi.fn().mockResolvedValue({ insightId: 'saved', status: 'READY' });
    render(
      <GrowthEntries
        branchId="b"
        entries={{ status: 'AVAILABLE', items: [], truncated: false }}
        onGenerate={generate}
      />
    );
    const start = screen.getByLabelText('From');
    const end = screen.getByLabelText('Through');
    fireEvent.change(start, { target: { value: '2026-10-01' } });
    fireEvent.change(end, { target: { value: to } });
    fireEvent.click(screen.getByText('Generate insight'));
    expect(generate).not.toHaveBeenCalled();
    expect(end).toHaveFocus();
    expect(end).toHaveAccessibleDescription(/45 days/);
    expect(start).toBeEnabled();
    expect(end).toBeEnabled();

    fireEvent.change(end, { target: { value: '2026-11-14' } });
    fireEvent.click(screen.getByText('Generate insight'));
    await waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  }
);

it.each(['INVALID', 'DENIED', 'CONFLICT'])(
  'unlocks dates after a definite %s response',
  async (error) => {
    render(
      <GrowthEntries
        branchId="b"
        entries={{ status: 'AVAILABLE', items: [], truncated: false }}
        onGenerate={vi.fn().mockResolvedValue({ error })}
      />
    );
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-10-01' } });
    fireEvent.change(screen.getByLabelText('Through'), { target: { value: '2026-10-01' } });
    fireEvent.click(screen.getByText('Generate insight'));
    await screen.findByRole('alert');
    expect(screen.getByLabelText('From')).toBeEnabled();
    expect(screen.getByLabelText('Through')).toBeEnabled();
    expect(screen.getByText('Generate insight')).toBeEnabled();
    expect(screen.queryByText('Reconcile saved request')).toBeNull();
  }
);
