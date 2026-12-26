'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { CalendarClock, Video } from 'lucide-react';
import { trpc } from '@/lib/trpc';
import { joinWindowFor } from '@/lib/meetings/materialize';
import { buttonVariants } from '@/components/ui/button';
import { QueryError } from '@/components/ui/query-error';
import { SectionCard } from '@/components/ui/section-card';

function localTime(date: Date) {
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function OccurrenceJoinLinks({
  meeting,
}: {
  meeting: { id: string; startTime: Date; endTime: Date };
}) {
  // This meeting-scoped read also fills in newly due slots as the rolling
  // materialisation window advances. Only a real occurrence can open a lobby.
  const query = trpc.meetings.getOccurrences.useQuery({ meetingId: meeting.id });
  const [now, setNow] = useState(() => Date.now());
  const schedule = query.data
    ?.filter(
      (slot) =>
        !slot.cancelledAt &&
        !['CANCELLED', 'DRAFT', 'ENDING', 'ENDED'].includes(slot.status) &&
        slot.joinClosesAt.getTime() >= now
    )
    .sort((a, b) => a.scheduledStart.getTime() - b.scheduledStart.getTime())
    .slice(0, 5);
  const nextChange = Math.min(
    ...(schedule ?? []).map((slot) =>
      slot.joinOpensAt.getTime() > now
        ? slot.joinOpensAt.getTime()
        : slot.joinClosesAt.getTime() + 1
    )
  );

  useEffect(() => {
    if (!Number.isFinite(nextChange)) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(nextChange - Date.now(), 2_147_483_647)
    );
    return () => clearTimeout(timer);
  }, [nextChange, now]);

  if (query.isError)
    return <QueryError subject="the meeting schedule" onRetry={() => void query.refetch()} />;
  const preview = query.data?.length === 0 && meeting.startTime.getTime() > now;
  return (
    <SectionCard
      id="occurrences"
      eyebrow="OCCURRENCES"
      title="Meeting schedule"
      className="scroll-mt-6"
    >
      {!schedule ? (
        <p role="status" className="text-sm text-text-muted">
          Loading schedule…
        </p>
      ) : schedule.length ? (
        <ul className="divide-y divide-border-subtle">
          {schedule.map((slot) => (
            <li
              key={slot.id}
              className="flex flex-wrap items-center justify-between gap-3 py-4 first:pt-0 last:pb-0"
            >
              <div className="flex items-start gap-3">
                <CalendarClock className="mt-0.5 size-4 text-text-muted" />
                <div>
                  <p className="text-sm font-medium text-text-strong">
                    {localTime(slot.scheduledStart)}
                  </p>
                  <p className="text-xs text-text-muted">Ends {localTime(slot.scheduledEnd)}</p>
                </div>
              </div>
              {slot.joinOpensAt.getTime() <= now ? (
                <Link className={buttonVariants({ size: 'touch' })} href={`/meet/${slot.publicId}`}>
                  <Video /> Open lobby
                </Link>
              ) : (
                <p className="text-sm text-text-muted">Lobby opens {localTime(slot.joinOpensAt)}</p>
              )}
            </li>
          ))}
        </ul>
      ) : preview ? (
        <p className="text-sm text-text-muted">
          Scheduled for {localTime(meeting.startTime)}. Lobby opens{' '}
          {localTime(joinWindowFor(meeting.startTime, meeting.endTime).joinOpensAt)}.
        </p>
      ) : (
        <p className="text-sm text-text-muted">No upcoming occurrences.</p>
      )}
    </SectionCard>
  );
}
