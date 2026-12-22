'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SectionCard } from '@/components/ui/section-card';
import { trpc } from '@/lib/trpc';
import { afterDays, stayLink, stayQuery, StayFailure, StayLoading } from './stay-display';

export function AvailabilityGrid({ branchId }: { branchId: string }) {
  const [from, setFrom] = useState('');
  const options = trpc.hotelReservations.options.useQuery({ branchId }, stayQuery);
  const today = options.data?.businessDate ?? '';
  const start = from || today;
  const end = afterDays(start, 7);
  const days = Array.from({ length: 7 }, (_, i) => afterDays(start, i));
  const grid = trpc.hotelReservations.availability.useQuery(
    { branchId, arrivalDate: start, departureDate: end },
    { ...stayQuery, enabled: Boolean(start && end && !options.error) }
  );
  if (options.error)
    return <StayFailure error={options.error} retry={() => void options.refetch()} />;
  if (!options.data) return <StayLoading label="Availability" />;
  const cells = new Map(grid.data?.map((row) => [row.roomTypeId + ':' + row.date, row]));
  return (
    <div className="space-y-4">
      <SectionCard title="Seven-day view" eyebrow={'Business date · ' + today}>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const day = String(new FormData(event.currentTarget).get('from'));
            if (day === start) void grid.refetch();
            else setFrom(day);
          }}
        >
          <label className="min-w-0 text-sm font-medium">
            First date
            <Input
              type="date"
              name="from"
              key={start}
              defaultValue={start}
              required
              min={today}
              className="mt-2 h-11"
            />
          </label>
          <Button type="submit" size="touch" disabled={grid.isFetching}>
            Show week
          </Button>
          <Button
            type="button"
            variant="outline"
            size="touch"
            disabled={start <= today || grid.isFetching}
            onClick={() => setFrom(afterDays(start, -7) < today ? today : afterDays(start, -7))}
          >
            Previous week
          </Button>
          <Button
            type="button"
            variant="outline"
            size="touch"
            disabled={grid.isFetching}
            onClick={() => setFrom(end)}
          >
            Next week
          </Button>
        </form>
      </SectionCard>
      {grid.error ? (
        <StayFailure error={grid.error} retry={() => void grid.refetch()} />
      ) : !grid.data ? (
        <StayLoading label="Checking inventory" />
      ) : (
        <SectionCard title="Remaining inventory by date">
          {!options.data.roomTypes.length ? (
            <p className="text-sm text-text-muted">
              Add an active room type in property settings to see availability.
            </p>
          ) : (
            <>
              <p className="mb-4 text-sm text-text-muted">
                Select a date to start a reservation. Check the exact stay or day-use hours before
                promising a room. A guest needs the same unit throughout.
              </p>
              <div
                className="overflow-x-auto"
                tabIndex={0}
                role="region"
                aria-label="Availability by room type and date"
              >
                <table className="w-full text-sm tabular-nums">
                  <thead className="font-mono text-xs uppercase text-text-muted">
                    <tr>
                      <th className="px-3 py-2 text-left" scope="col">
                        Room type
                      </th>
                      {days.map((day) => (
                        <th
                          key={day}
                          scope="col"
                          className="whitespace-nowrap px-3 py-2 text-right"
                        >
                          {day}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {options.data.roomTypes.map((type) => (
                      <tr key={type.id} className="border-t border-border-subtle hover:bg-muted">
                        <th scope="row" className="min-w-36 px-3 py-2 text-left font-medium">
                          {type.name}
                          {!type.plans.length && (
                            <span className="block text-xs text-text-muted">No rate</span>
                          )}
                        </th>
                        {days.map((day) => {
                          const cell = cells.get(type.id + ':' + day);
                          const count = cell ? cell.available + ' / ' + cell.supply : '—';
                          return (
                            <td key={day} className="px-3 py-1 text-right">
                              {type.plans.length && cell ? (
                                <Link
                                  className="inline-flex min-h-11 min-w-11 items-center justify-end whitespace-nowrap underline underline-offset-4 hover:text-text-muted focus-visible:ring-2 focus-visible:ring-ring"
                                  aria-label={
                                    type.name +
                                    ' on ' +
                                    day +
                                    ', ' +
                                    cell.available +
                                    ' of ' +
                                    cell.supply +
                                    ' available'
                                  }
                                  href={
                                    stayLink('/hotel/reservations', branchId) +
                                    '&new=1&arrival=' +
                                    day +
                                    '&roomTypeId=' +
                                    encodeURIComponent(type.id)
                                  }
                                >
                                  {count}
                                </Link>
                              ) : (
                                count
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-3 text-xs text-text-muted">
                Each cell shows available units out of total supply after room blocks. A zero can
                still be waitlisted.
              </p>
            </>
          )}
        </SectionCard>
      )}
    </div>
  );
}
