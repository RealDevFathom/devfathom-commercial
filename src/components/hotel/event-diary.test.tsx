import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventDiary } from './event-diary';

const api = vi.hoisted(() => ({
  refetch: vi.fn(),
  mutate: vi.fn(),
  quote: vi.fn(),
  conflict: () => {},
  price: 27500,
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    hotelEvents: {
      diary: {
        useQuery: () => ({
          data: {
            currency: 'PKR',
            businessDate: '2027-01-01',
            timezone: 'Asia/Karachi',
            events: [],
            spaces: [
              {
                id: 'hall',
                name: 'Orchid',
                layouts: [{ layout: 'Banquet', capacity: 120 }],
                maxCapacity: 120,
                pricing: { dailyMinor: 1300000 },
                setupMinutes: 30,
                teardownMinutes: 15,
              },
            ],
            extras: [{ id: 'lunch', name: 'Lunch box', priceMinor: api.price }],
          },
          refetch: api.refetch,
        }),
      },
      quote: { useQuery: api.quote },
      book: {
        useMutation: ({ onError }: { onError: (error: { data: { code: string } }) => void }) => {
          api.conflict = () => onError({ data: { code: 'CONFLICT' } });
          return { mutate: api.mutate, reset: vi.fn() };
        },
      },
    },
  },
}));

const button = (name: string) => screen.getByRole('button', { name });
const check = () => fireEvent.submit(button('Check availability and quote').closest('form')!);
const confirm = () => fireEvent.submit(button('Confirm booking').closest('form')!);

describe('Event diary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.price = 27500;
    api.quote.mockImplementation(() => ({
      data: {
        quoteKey: 'price-' + api.price,
        snapshot: {
          currency: 'PKR',
          space: 'Orchid',
          date: '2027-01-01',
          start: '13:00',
          end: '15:00',
          baseMinor: 1300000,
          extrasMinor: 4 * api.price,
          minimumAdjustmentMinor: 0,
          eventServicesTaxBps: 1200,
          priceMode: 'EXCLUSIVE',
          taxMinor: (1300000 + 4 * api.price) * 0.12,
          totalMinor: Math.round((1300000 + 4 * api.price) * 1.12),
        },
      },
    }));
    const diary = () => <EventDiary branchId="branch" capabilities={[]} support={false} />;
    const { rerender } = render(diary());
    api.refetch.mockImplementation(() => rerender(diary()));
    fireEvent.click(button('New event'));
  });
  afterEach(cleanup);

  it('moves focus to the builder and restores the diary action on return', () => {
    expect(screen.getByText('New event')).toHaveFocus();
    fireEvent.click(button('Back to diary'));
    expect(button('New event')).toHaveFocus();
  });

  it('reloads the product prices and requires review of the new total without losing event details', () => {
    fireEvent.change(screen.getByLabelText('Guests'), { target: { value: '4' } });
    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '13:00' } });
    fireEvent.change(screen.getByLabelText('End on the same date'), { target: { value: '15:00' } });
    fireEvent.change(screen.getByLabelText(/Lunch box/), { target: { value: '4' } });
    check();
    fireEvent.change(screen.getByLabelText('Event name'), { target: { value: 'Team lunch' } });
    fireEvent.change(screen.getByLabelText('Organizer'), { target: { value: 'Test team' } });
    confirm();
    expect(api.mutate).toHaveBeenCalledTimes(1);
    api.price = 30000;
    act(() => api.conflict());
    expect(api.refetch).toHaveBeenCalledOnce();
    expect(screen.queryByText('Confirm booking')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Lunch box · PKR 300.00')).toHaveValue(4);
    check();
    expect(screen.getByLabelText('Event name')).toHaveValue('Team lunch');
    expect(screen.getByLabelText('Organizer')).toHaveValue('Test team');
    expect(screen.getByText('PKR 15,904.00')).toBeVisible();
    confirm();
    expect(api.mutate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed/ }));
    confirm();
    expect(api.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'Team lunch',
        organizer: 'Test team',
        quoteKey: 'price-30000',
      }),
      expect.anything()
    );
  });
});
