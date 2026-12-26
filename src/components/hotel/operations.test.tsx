import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HotelReports } from './close-panel';
import { Accounts } from './distribution-panel';
import { Folios } from './folio-panel';

const h = vi.hoisted(() => ({ register: vi.fn(), today: '2028-03-02' }));
vi.mock('@/lib/trpc', () => {
  const mutation = { useMutation: () => ({ mutate: vi.fn(), reset: vi.fn() }) };
  const accounts = {
    register: { useMutation: () => ({ mutate: h.register, reset: vi.fn() }) },
    list: { useQuery: () => ({ data: { stock: [], partners: [], referrals: [] } }) },
    refer: mutation,
    deactivate: mutation,
  };
  const report = {
    currency: 'PKR',
    closed: true,
    day: '2028-03-01',
    summary: {
      day: '2028-03-01',
      occupancyPct: 50,
      occupied: 1,
      capacity: 2,
      noShows: 0,
      cancellations: 0,
      adrMinor: '10000',
      revParMinor: '5000',
      netMinor: '11200',
      taxMinor: '1120',
      collectionsMinor: '12320',
      refundsMinor: '0',
      cashMinor: '12320',
      receivablesMinor: '0',
      guestCreditMinor: '0',
      departments: { ROOMS: '10000', EVENTS: '1200' },
      events: { eventCount: 1, attendance: 3, netMinor: '1200', collectionsMinor: '1320' },
      arrivalsBySource: [{ source: 'DIRECT', count: 1 }],
    },
    forecast: Array.from({ length: 30 }, (_, i) => ({
      arrivalDate: new Date(Date.UTC(2028, 2, i + 2)),
      _count: 1,
    })),
  };
  return {
    trpc: {
      hotelAgents: accounts,
      hotelChannels: accounts,
      hotelReservations: {
        directBooking: {
          useQuery: () => ({ data: { rates: [], ratePlanIds: [], slug: 'harbour' } }),
        },
        setDirectBooking: mutation,
      },
      hotelReports: { daily: { useQuery: () => ({ data: report }) } },
      hotelPayments: { collect: mutation, refund: mutation },
      hotelFolios: {
        attachExtra: mutation,
        stopExtra: mutation,
        postExtra: mutation,
        reverse: mutation,
        postNights: mutation,
        statement: {
          useQuery: () => ({
            data: {
              property: 'Harbour Hotel',
              day: h.today,
              dates: {
                invoiceDate: '2028-03-01',
                checkInDate: '2028-02-29',
                checkOutDate: '2028-03-01',
                timezone: 'Asia/Karachi',
              },
              balanceMinor: BigInt(0),
              extras: [],
              pending: [],
              folio: {
                id: 'f',
                currency: 'PKR',
                status: 'CLOSED',
                folioNumber: 'FOL-01',
                reservation: {
                  confirmationNumber: 'RSV-01',
                  arrivalDate: new Date('2028-02-29'),
                  departureDate: new Date('2028-03-04'),
                },
                stayExtras: [],
                entries: [],
                payments: [],
              },
            },
          }),
        },
      },
    },
  };
});

const selection = { branchId: 'harbour', capabilities: [], support: false };

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe('Hotel operations', () => {
  it.each([true, false])('validates percentage at the field for channel=%s', (channel) => {
    render(<Accounts {...selection} channel={channel} />);
    const field = screen.getByLabelText('Commission (%)');
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Partner' } });
    const add = (value: string) => {
      fireEvent.change(field, { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: 'Add account' }));
    };
    for (const value of ['101.55', '-1', '12.001']) {
      add(value);
      expect(field).toHaveAttribute('aria-invalid', 'true');
      expect(field).toHaveAccessibleDescription(/0% to 100%/);
      expect(field).toHaveFocus();
    }
    expect(h.register).not.toHaveBeenCalled();
    for (const [value, bps] of [
      ['12.50', 1250],
      ['0', 0],
      ['100', 10000],
    ] as const) {
      add(value);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(h.register).toHaveBeenLastCalledWith({
        branchId: 'harbour',
        name: 'Partner',
        commissionBps: bps,
      });
    }
  });

  it('keeps events and the full forecast in the daily report print flow', () => {
    const { container } = render(<HotelReports {...selection} />);
    const report = within(container.querySelector<HTMLElement>('[data-report-print]')!);
    expect(report.getByText('Banquets and events')).toBeInTheDocument();
    expect(report.getByText('PKR 13.20')).toBeInTheDocument();
    expect(report.getByText('Bookings by arrival source')).toBeInTheDocument();
    expect(report.getByText('2028-03-31')).toBeInTheDocument();
    expect(report.getByRole('button', { name: 'Print report' })).toHaveAttribute('type', 'button');
  });

  it('prints a stable invoice with the booked range and actual early departure after two closes', () => {
    h.today = '2028-03-01';
    const invoice = () => <Folios {...selection} reservationId="stay" />;
    const { container, rerender } = render(invoice());
    const first = container.querySelector('[data-report-print]')!;
    expect(first).toHaveTextContent('Final invoice · 2028-03-01');
    expect(first).toHaveTextContent('Booked for 2028-02-29 – 2028-03-04');
    expect(first).toHaveTextContent(
      'Checked in 2028-02-29 · Checked out 2028-03-01 · Asia/Karachi'
    );
    const original = first.textContent;
    h.today = '2028-03-03';
    rerender(invoice());
    expect(container.querySelector('[data-report-print]')?.textContent).toBe(original);
  });
});
