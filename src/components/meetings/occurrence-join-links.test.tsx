import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OccurrenceJoinLinks } from './occurrence-join-links';

const occurrences = vi.hoisted(() => vi.fn());
vi.mock('@/lib/trpc', () => ({
  trpc: { meetings: { getOccurrences: { useQuery: occurrences } } },
}));

const meeting = {
  id: 'briefing',
  startTime: new Date('2027-02-16T16:00:00Z'),
  endTime: new Date('2027-02-16T17:00:00Z'),
};
const slot = {
  id: 'event',
  publicId: 'public-event',
  scheduledStart: meeting.startTime,
  scheduledEnd: meeting.endTime,
  joinOpensAt: new Date('2027-02-16T15:55:00Z'),
  joinClosesAt: new Date('2027-02-16T17:05:00Z'),
  status: 'SCHEDULED',
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));
});
afterEach(() => vi.useRealTimers());

it('shows the schedule beyond the rolling window without inventing a lobby link', () => {
  occurrences.mockReturnValue({ data: [] });
  render(<OccurrenceJoinLinks meeting={meeting} />);
  expect(screen.getByText(/Scheduled for/)).toHaveTextContent('Lobby opens');
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
});

it.each(['CANCELLED', 'ENDING', 'ENDED', 'DRAFT'])('does not offer a lobby for %s', (status) => {
  vi.setSystemTime(slot.scheduledStart);
  occurrences.mockReturnValue({ data: [{ ...slot, status }] });
  render(<OccurrenceJoinLinks meeting={meeting} />);
  expect(screen.getByText('No upcoming occurrences.')).toBeVisible();
  expect(screen.queryByText(/Lobby opens/)).not.toBeInTheDocument();
});

it('opens and closes the lobby action at the actual occurrence boundaries without a reload', () => {
  vi.setSystemTime(new Date(slot.joinOpensAt.getTime() - 1000));
  occurrences.mockReturnValue({ data: [slot] });
  render(<OccurrenceJoinLinks meeting={meeting} />);
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  act(() => vi.advanceTimersByTime(1000));
  expect(screen.getByRole('link', { name: 'Open lobby' })).toHaveAttribute(
    'href',
    '/meet/public-event'
  );
  act(() => vi.advanceTimersByTime(slot.joinClosesAt.getTime() - slot.joinOpensAt.getTime() + 1));
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
});
