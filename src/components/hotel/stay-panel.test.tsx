import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { selectFieldControl } from '@/lib/testing/select-field';
import { StayPanel } from './stay-panel';
import { StayPage } from './stay-page';
import { afterDays, stayMoney, type StaySelection } from './stay-display';

const h = vi.hoisted(() => ({
  mutation: vi.fn(),
  query: vi.fn(),
  push: vi.fn(),
  status: 'CONFIRMED',
  hasGuestLink: false,
  date: '2028-02-29',
  available: 3,
  conflict: false,
  tenancy: false,
  groupId: null as string | null,
}));
vi.mock('@/server/trpc', () => ({
  createTRPCContext: async () => ({
    entitlements: { enabledModules: ['hotel-core', 'hotel-reservations'] },
  }),
}));
vi.mock('@/server/routers/hotel-property', () => ({
  hotelPropertyRouter: {
    createCaller: () => ({
      access: {
        propertiesByCapability: async () => ({
          userId: 'staff',
          organizationId: 'org',
          properties: [
            { branchId: 'hotel', name: 'Harbour', capabilities: ['hotel:reservations'] },
          ],
        }),
      },
    }),
  },
}));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'staff', organizationId: 'org' } } }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: h.push, push: h.push }) }));
vi.mock('@/lib/trpc', () => {
  function action(key: string) {
    return {
      useMutation: () => ({
        reset: vi.fn(),
        mutate: (input: unknown, callbacks?: { onError?: (error: unknown) => void }) => {
          h.mutation(key, input);
          if (key === 'create' && h.conflict) callbacks?.onError?.({ data: { code: 'CONFLICT' } });
        },
      }),
    };
  }
  function read(key: string, data: () => unknown) {
    return {
      useQuery: (input: unknown, options: { enabled?: boolean }) => {
        if (options.enabled !== false) h.query(key, input);
        return { data: data(), refetch: vi.fn() };
      },
    };
  }
  const unit = { roomId: 'room', bedId: null, roomNumber: '108', bedLabel: null };
  const stay = () => ({
    ...unit,
    id: 'reservation',
    tenancy: h.tenancy
      ? {
          property: 'Harbour apartments',
          segments: [
            { from: '2028-02-29', to: '2028-03-01', rate: 'Monthly', totalMinor: '22000' },
          ],
        }
      : null,
    inventoryKind: h.tenancy ? 'UNIT' : 'ROOM',
    specialRequests: h.tenancy ? 'Confidential requests' : null,
    identityCaptured: h.tenancy,
    confirmationNumber: 'RSV-123',
    groupId: h.groupId,
    groupCode: h.groupId,
    groupSize: h.groupId ? 2 : 1,
    currency: 'PKR',
    totalMinor: '22000',
    status: h.status,
    hasGuestLink: h.hasGuestLink,
    firstName: 'Nida',
    lastName: 'Test',
    arrivalDate: h.date,
    departureDate: '2028-03-01',
    version: 4,
    adults: 2,
    children: 0,
  });
  const list = () => ({
    businessDate: '2028-02-29',
    timezone: 'Asia/Karachi',
    reservations: [stay()],
  });
  const plan = { id: 'rate', billingCycle: 'NIGHTLY', minimumNights: 1, name: 'Rack' };
  const type = {
    id: 'std',
    inventoryKind: 'ROOM',
    name: 'Deluxe',
    maxAdults: 2,
    maxChildren: 2,
    plans: [
      plan,
      { ...plan, id: 'short', billingCycle: 'SLOT', name: 'Visit' },
      { ...plan, id: 'long', minimumNights: 7, name: 'Weekly deal' },
    ],
  };
  return {
    trpc: {
      hotelFolios: {
        statement: read('statement', () => ({
          balanceMinor: BigInt(10000),
          day: '2028-02-29',
          pending: [{ totalMinor: BigInt(22000) }],
        })),
      },
      hotelReservations: {
        guestLink: action('guestLink'),
        revokeGuestLink: action('revokeGuestLink'),
        list: read('list', list),
        confirm: action('confirm'),
        confirmGroup: action('confirmGroup'),
        cancel: action('cancel'),
        cancelGroup: action('cancelGroup'),
        noShow: action('noShow'),
        options: read('options', () => ({ roomTypes: [type], businessDate: '2028-02-29' })),
        availability: read('availability', () => [
          { roomTypeId: 'std', date: '2028-02-29', supply: 3, available: 1 },
        ]),
        quote: read('quote', () => ({
          available: h.available,
          netMinor: '20000',
          taxMinor: '2000',
          totalMinor: '22000',
          currency: 'PKR',
        })),
        guests: read('guests', () => []),
        create: action('create'),
        waitlist: action('waitlist'),
        waitlistQueue: read('waitlistQueue', () => [{ ...stay(), id: 'wait', quantity: 1 }]),
        promoteWaitlist: action('promoteWaitlist'),
        cancelWaitlist: action('cancelWaitlist'),
      },
      hotelFrontDesk: {
        board: read('board', list),
        units: read('units', () => [unit]),
        checkIn: action('checkIn'),
        checkOut: action('checkOut'),
        move: action('move'),
        captureIdentity: action('identity'),
        extend: action('extend'),
      },
    },
  };
});

const selection: StaySelection = {
  organizationId: 'org',
  userId: 'staff',
  branchId: 'hotel',
  desk: false,
  captureIdentity: false,
  tasks: ['/hotel/reservations', '/hotel/front-desk'],
};
const props = { selection, creating: false, id: 'reservation' };
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
function fill(name: string, value: string) {
  fireEvent.change(
    selectFieldControl(
      screen.getByLabelText(name, {
        selector: 'button,input',
      })
    ),
    { target: { value } }
  );
}
afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  h.date = '2028-02-29';
  h.status = 'CONFIRMED';
  h.hasGuestLink = false;
  h.groupId = null;
  h.available = 3;
  h.conflict = false;
  h.tenancy = false;
});

describe('Guest stay workflows', () => {
  it('lets staff revoke a cancelled stay link without issuing a replacement', async () => {
    h.status = 'CANCELLED';
    h.hasGuestLink = true;
    render(<StayPanel {...props} selection={{ ...selection, guestLinks: true }} />);
    expect(screen.queryByRole('button', { name: 'Create guest link' })).toBeNull();
    click('Revoke guest link');
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(h.mutation).not.toHaveBeenCalled();
    click('Yes, revoke');
    expect(h.mutation).toHaveBeenCalledWith('revokeGuestLink', {
      branchId: 'hotel',
      id: 'reservation',
    });
  });

  it('hides closed guest link controls when access is cleared or a support session is active', () => {
    h.status = 'CANCELLED';
    const { rerender } = render(
      <StayPanel {...props} selection={{ ...selection, guestLinks: true }} />
    );
    expect(screen.queryByText('Guest access')).toBeNull();
    h.hasGuestLink = true;
    rerender(<StayPanel {...props} selection={{ ...selection, support: true }} />);
    expect(screen.queryByText('Guest access')).toBeNull();
  });

  it('blocks stale session data before issuing any reads', () => {
    render(<StayPanel {...props} selection={{ ...selection, organizationId: 'another' }} />);
    expect(screen.getByText('Session changed')).toBeInTheDocument();
    expect(h.query).not.toHaveBeenCalled();
  });
  it('keeps identity, requests and private links out of printable tenancy records', () => {
    h.tenancy = true;
    const { rerender } = render(<StayPanel {...props} />);
    click('View tenancy statement');
    expect(screen.getByText('Tenancy statement')).toBeInTheDocument();
    expect(screen.getByText(/Unit 108/)).toBeInTheDocument();
    expect(screen.getByText(/Monthly/)).toBeInTheDocument();
    expect(screen.queryByText('Confidential requests')).toBeNull();
    expect(screen.queryByText('Guest identity recorded.')).toBeNull();
    rerender(<StayPanel {...props} selection={{ ...selection, support: true }} />);
    expect(screen.queryByText('Print statement')).toBeNull();
    expect(screen.queryByText('View tenancy statement')).toBeNull();
  });
  it('shows the catch-up amount and requires settlement before checkout', () => {
    h.status = 'CHECKED_IN';
    render(
      <StayPanel {...props} selection={{ ...selection, desk: true, tasks: ['/hotel/folio'] }} />
    );
    click('Check out');
    expect(h.query).toHaveBeenCalledWith('statement', {
      branchId: 'hotel',
      reservationId: 'reservation',
    });
    expect(screen.getByText('PKR 320.00')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check out' })).toBeDisabled();
  });
  it('blocks support-session checkout and identity capture', () => {
    h.status = 'CHECKED_IN';
    render(
      <StayPanel
        {...props}
        selection={{ ...selection, desk: true, support: true, tasks: ['/hotel/folio'] }}
      />
    );
    expect(screen.queryByText('Check out')).toBeNull();
    expect(screen.queryByText('Record identity')).toBeNull();
  });
  it('keeps business dates and exact signed minor units across leap day', () => {
    expect(afterDays('2028-02-29', 1)).toBe('2028-03-01');
    expect(stayMoney('-1', 'PKR')).toBe('PKR -0.01');
    expect(stayMoney('9876543210123456789', 'PKR')).toBe('PKR 98,765,432,101,234,567.89');
  });
  it('submits a versioned check-in for the selected clean room only', () => {
    render(<StayPanel {...props} selection={{ ...selection, desk: true }} />);
    expect(h.query).toHaveBeenCalledWith('board', { branchId: 'hotel', id: 'reservation' });
    expect(screen.queryByText('Record identity')).toBeNull();
    expect(screen.queryByText('Open folio')).toBeNull();
    click('Check in');
    expect(h.mutation).not.toHaveBeenCalled();
    click('Check in');
    expect(h.mutation).toHaveBeenCalledWith('checkIn', {
      branchId: 'hotel',
      id: 'reservation',
      roomId: 'room',
      version: 4,
    });
  });
  it('requires the exact business date for arrivals', () => {
    h.date = '2028-03-02';
    render(<StayPanel {...props} selection={{ ...selection, desk: true }} />);
    expect(screen.queryByText('Check in')).toBeNull();
    expect(screen.getByText(/only available on/)).toBeInTheDocument();
  });
  it('requires a reason and reuses the selected group code for cancellation', () => {
    h.groupId = 'RSV-123';
    h.status = 'HOLD';
    render(<StayPanel {...props} />);
    click('Cancel group');
    click('Confirm group cancellation');
    expect(h.mutation).not.toHaveBeenCalled();
    fill('Reason', 'Changed dates');
    click('Confirm group cancellation');
    expect(h.mutation).toHaveBeenCalledWith('cancelGroup', {
      branchId: 'hotel',
      groupId: 'RSV-123',
      reason: 'Changed dates',
    });
  });
  it('shows date-specific availability links and advances by seven civil days', () => {
    render(<StayPanel {...props} id="" availability />);
    expect(
      screen.getByRole('link', { name: '1 / 3 available · Deluxe on 2028-02-29' })
    ).toHaveAttribute(
      'href',
      '/hotel/reservations?branchId=hotel&new=1&arrival=2028-02-29&roomTypeId=std'
    );
    click('Next week');
    expect(h.query).toHaveBeenCalledWith('availability', {
      branchId: 'hotel',
      arrivalDate: '2028-03-07',
      departureDate: '2028-03-14',
    });
  });
  it('quotes the entire central search across a month boundary and announces minimum stays', async () => {
    const initial = { arrival: '2028-02-29', departure: '2028-03-04', new: '1', branchId: 'hotel' };
    render(await StayPage({ desk: false, searchParams: Promise.resolve(initial) }));
    fill('Room type', 'std');
    fill('Rate plan', 'rate');
    expect(screen.getByLabelText(/Departure/)).toHaveValue('2028-03-04');
    click('Check availability');
    expect(h.query).toHaveBeenCalledWith(
      'quote',
      expect.objectContaining({
        arrivalDate: initial.arrival,
        departureDate: initial.departure,
      })
    );
    fill('Rate plan', 'long');
    expect(screen.getByLabelText(/Departure/)).toHaveValue('2028-03-07');
    expect(screen.getByText(/minimum stay of 7 nights/)).toBeInTheDocument();
  });
  it.each(['2028-02-29', '2028-02-30', '2028-05-01', 'invalid'])(
    'does not seed an invalid departure %s',
    (departure) => {
      const initial = { arrival: '2028-02-29', departure, roomTypeId: '', group: '' };
      render(<StayPanel {...props} id="" creating initial={initial} />);
      expect(screen.getByLabelText(/Departure/)).toHaveValue('2028-03-01');
      expect(screen.getByText(/Review the suggested dates/)).toBeInTheDocument();
    }
  );
  it('retires a conflicted quote, retaining guest details through a fresh waitlist search', () => {
    h.available = 1;
    h.conflict = true;
    render(<StayPanel {...props} id="" creating />);
    fill('Room type', 'std');
    fill('Rate plan', 'rate');
    click('Check availability');
    fill('First name', 'Ada');
    fill('Last name', 'Doe');
    click('Hold reservation');
    expect(screen.queryByText(/1 available/i)).toBeNull();
    expect(screen.queryByText('PKR 220.00')).toBeNull();
    expect(screen.getByRole('button', { name: 'Hold reservation' })).toBeDisabled();
    h.available = 0;
    click('Check availability');
    click('Add to waitlist');
    expect(h.mutation).toHaveBeenCalledWith(
      'waitlist',
      expect.objectContaining({
        guest: { firstName: 'Ada', lastName: 'Doe' },
      })
    );
  });
  it('holds a group without authoring money, reuses the retry key and discards stale quotes', () => {
    render(<StayPanel {...props} id="" creating />);
    fill('Room type', 'std');
    fill('Rate plan', 'rate');
    fireEvent.change(screen.getByLabelText(/Number of rooms/), { target: { value: '2' } });
    click('Check availability');
    expect(screen.getByText('PKR 440.00')).toBeInTheDocument();
    fill('First name', 'Ada');
    fill('Last name', 'Doe');
    click('Hold group');
    click('Hold group');
    expect(h.mutation.mock.calls[0]).toEqual(h.mutation.mock.calls[1]);
    expect(h.mutation).toHaveBeenCalledWith('create', {
      branchId: 'hotel',
      arrivalDate: '2028-02-29',
      departureDate: '2028-03-01',
      roomTypeId: 'std',
      ratePlanId: 'rate',
      adults: 1,
      children: 0,
      quantity: 2,
      guest: { firstName: 'Ada', lastName: 'Doe' },
      source: 'WALK_IN',
      idempotencyKey: expect.any(String),
    });
    fill('Rate plan', 'short');
    expect(screen.getByRole('button', { name: 'Hold group' })).toBeDisabled();
  });
  it('waitlists sold-out day-use bookings without locking a rate or room', () => {
    h.available = 0;
    render(<StayPanel {...props} id="" creating />);
    fill('Room type', 'std');
    fill('Rate plan', 'short');
    fill('Start time', '09:00');
    fill('End time', '16:00');
    click('Check availability');
    fill('First name', 'Ada');
    fill('Last name', 'Doe');
    click('Add to waitlist');
    expect(h.mutation).toHaveBeenCalledWith(
      'waitlist',
      expect.objectContaining({
        branchId: 'hotel',
        slotStart: '09:00',
        slotEnd: '16:00',
        departureDate: '2028-03-01',
      })
    );
  });
  it('requests a fresh hold from the waitlist using only the property and request ID', () => {
    render(<StayPanel {...props} id="" />);
    click('Check and hold');
    expect(h.mutation).toHaveBeenCalledWith('promoteWaitlist', { branchId: 'hotel', id: 'wait' });
  });
});
