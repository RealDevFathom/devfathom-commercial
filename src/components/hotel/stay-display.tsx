import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/routers/_app';
import type { HotelTask } from '@/lib/hotel/navigation';
import { calendarDay, calendarDayIso } from '@/lib/hotel/inventory';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill, type StatusTone } from '@/components/ui/status-pill';

export type StaySelection = {
  userId: string;
  organizationId: string;
  branchId: string;
  desk: boolean;
  captureIdentity: boolean;
  support?: boolean;
  guestLinks?: boolean;
  tasks: HotelTask['href'][];
};
export type Reservations = inferRouterOutputs<AppRouter>['hotelReservations'];
export type Stay = Reservations['list']['reservations'][number];

export function stayLink(path: HotelTask['href'], branchId: string, reservationId?: string) {
  const params = new URLSearchParams({ branchId });
  if (reservationId) params.set('reservationId', reservationId);
  return path + '?' + params.toString();
}

// The server supplies civil dates in the property's timezone. Treating these
// as local browser instants would shift bookings across midnight.
export function afterDays(date: string, days: number) {
  if (!date) return '';
  const value = calendarDay(date);
  value.setUTCDate(value.getUTCDate() + days);
  return Number.isFinite(value.getTime()) ? calendarDayIso(value) : '';
}

export function stayMoney(value: bigint | string, currency: string) {
  const raw = BigInt(value);
  const amount = raw < 0 ? -raw : raw;
  return (
    currency +
    (raw < 0 ? ' -' : ' ') +
    (amount / BigInt(100)).toLocaleString('en-US') +
    '.' +
    String(amount % BigInt(100)).padStart(2, '0')
  );
}

export function unitName(unit: {
  roomNumber: string | null;
  bedLabel: string | null;
  inventoryKind?: string;
}) {
  return unit.roomNumber
    ? (unit.inventoryKind === 'UNIT' ? 'Unit ' : 'Room ') +
        unit.roomNumber +
        (unit.bedLabel ? ' · Bed ' + unit.bedLabel : '')
    : 'Awaiting room';
}

export function StayDates({ stay }: { stay: Stay }) {
  return (
    <span className="tabular-nums">
      {stay.arrivalDate}
      {stay.slotStart ? ' · ' + stay.slotStart + ' – ' + stay.slotEnd : ' – ' + stay.departureDate}
    </span>
  );
}

const states: Record<string, [string, StatusTone]> = {
  HOLD: ['On hold', 'warning'],
  CONFIRMED: ['Confirmed', 'info'],
  CHECKED_IN: ['In house', 'success'],
  CHECKED_OUT: ['Checked out', 'neutral'],
  NO_SHOW: ['No show', 'danger'],
  CANCELLED: ['Cancelled', 'danger'],
  EXPIRED: ['Expired', 'neutral'],
};

export function StayStatus({ status }: { status: string }) {
  const [label, tone] = states[status] ?? ['Unknown', 'neutral'];
  return <StatusPill status={label} tone={tone} />;
}

export function explainFailure(error: { message?: string; data?: { code?: string } | null }) {
  switch (error.data?.code) {
    case 'UNAUTHORIZED':
    case 'FORBIDDEN':
      return 'Access changed. Choose your property again or ask your administrator to check your role.';
    case 'BAD_REQUEST':
    case 'NOT_FOUND':
    case 'PRECONDITION_FAILED':
    case 'CONFLICT':
      return error.message || 'Please check your entries and try again.';
    default:
      return 'Could not reach the property. Check your connection and try again.';
  }
}

export function StayLoading({ label }: { label: string }) {
  return (
    <SectionCard title={label}>
      <p role="status" className="text-sm text-text-muted">
        Loading property data…
      </p>
    </SectionCard>
  );
}

export function StayFailure({
  error,
  retry,
}: {
  error: Parameters<typeof explainFailure>[0];
  retry: () => void;
}) {
  return (
    <SectionCard title="Could not load this view">
      <p role="alert" className="mb-3 text-sm text-destructive">
        {explainFailure(error)}
      </p>
      <Button size="touch" variant="outline" onClick={retry}>
        Try again
      </Button>
    </SectionCard>
  );
}

// Guest information should leave the query cache as soon as the view closes.
export const stayQuery = {
  retry: false,
  staleTime: 0,
  gcTime: 0,
  refetchOnMount: 'always',
} as const;
