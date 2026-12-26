/**
 * Meetings page pagination (#38, #44).
 *
 * #38 replaced two silent truncations — an unbounded `getAll` fetch and a bare
 * `.slice(0, 10)` on the Past list — with one bounded page plus a control that
 * reaches the rest.
 *
 * #44 replaces where Past comes FROM. It used to be derived client-side from
 * whatever `getAll` had loaded, and `getAll` is ordered furthest-future first:
 * on a calendar whose future exceeds one page, every early page was
 * future-only, so the Past section read "0 past of 50 meetings loaded" until
 * the user had clicked through the entire future calendar. Past now has its own
 * server-side query and its own cursor.
 *
 * These cases pin the replacement: the first render shows past meetings no
 * matter how large Upcoming is, everything loaded is rendered, and whenever the
 * server says another PAST page exists the control that fetches it is on
 * screen.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const HOUR = 60 * 60 * 1000;

type Meeting = {
  id: string;
  title: string;
  description: string | null;
  startTime: Date;
  endTime: Date;
  location: string | null;
  recurrence: string | null;
  attendees: Array<{ joinedAt?: Date | null; user: { id: string; name: string; avatar: null } }>;
};

const meeting = (title: string, startTime: Date): Meeting => ({
  id: title,
  title,
  description: null,
  startTime,
  endTime: new Date(startTime.getTime() + HOUR),
  location: null,
  recurrence: null,
  attendees: [],
});

const mocks = vi.hoisted(() => ({
  upcoming: [] as unknown[],
  pages: [] as Array<{ items: unknown[]; nextCursor?: string }>,
  hasNextPage: false,
  fetchNextPage: vi.fn(),
  create: vi.fn(),
  failed: false,
  retry: vi.fn(),
  remove: vi.fn(),
  refreshDetail: vi.fn(),
  refreshSchedule: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@/components/entitlements-provider', () => ({
  useEntitlements: () => ({ enabledModules: ['meetings'] }),
}));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user_1', name: 'Member', role: 'EMPLOYEE' } } }),
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('../dashboard/revenue-chart', () => ({ RevenueChart: () => null }));
vi.mock('@/lib/assistant-store', () => ({ useAssistant: () => undefined }));
vi.mock('@/lib/trpc', () => {
  const empty = { useQuery: () => ({ isLoading: false }) };
  const mutation = () => ({ useMutation: () => ({ mutate: vi.fn(), isPending: false }) });
  return {
    trpc: {
      useUtils: () => ({
        meetings: {
          getUpcoming: { invalidate: vi.fn() },
          getPast: { invalidate: vi.fn() },
          getById: { invalidate: mocks.refreshDetail },
          getOccurrences: { invalidate: mocks.refreshSchedule },
          getAttendanceReport: { invalidate: vi.fn() },
        },
      }),
      meetings: {
        memberOptions: { useQuery: () => ({ data: [] }) },
        getUpcoming: {
          useQuery: () => ({
            data: mocks.upcoming,
            isLoading: false,
            isError: mocks.failed,
            refetch: mocks.retry,
          }),
        },
        // Past has its own infinite query, entirely separate from Upcoming's.
        getPast: {
          useInfiniteQuery: () => ({
            data: { pages: mocks.pages },
            fetchNextPage: mocks.fetchNextPage,
            hasNextPage: mocks.hasNextPage,
            isFetchingNextPage: false,
          }),
        },
        create: {
          useMutation: ({ onSuccess }: { onSuccess: () => void }) => ({
            mutate: (data: unknown) => {
              mocks.create(data);
              onSuccess();
            },
            isPending: false,
          }),
        },
        update: { useMutation: () => ({ mutate: mocks.update, isPending: false }) },
        delete: {
          useMutation: ({
            onSuccess,
          }: {
            onSuccess: (result: unknown, input: unknown) => void;
          }) => ({
            mutate: (input: unknown) => {
              mocks.remove(input);
              onSuccess({}, input);
            },
            reset: vi.fn(),
            isPending: false,
          }),
        },
      },
      dashboard: {
        getStats: empty,
        getRecentActivity: empty,
        getUpcomingDeadlines: empty,
        getProjectCards: empty,
        getMyTasks: empty,
        getPreferences: empty,
        updatePreferences: mutation(),
      },
    },
  };
});

const { DashboardContent } = await import('../dashboard/dashboard-content');
const { MeetingsContent } = await import('./meetings-content');

const past = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    meeting(`Past meeting ${i}`, new Date(Date.now() - (i + 2) * HOUR))
  );

const future = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    meeting(`Future meeting ${i}`, new Date(Date.now() + (i + 2) * HOUR))
  );

describe('MeetingsContent pagination', () => {
  beforeEach(() => {
    mocks.upcoming = [];
    mocks.pages = [];
    mocks.hasNextPage = false;
    mocks.fetchNextPage.mockClear();
  });

  // The defect issue #44 reports, at the surface that shows it. A tenant whose
  // future calendar runs well past one page used to render an empty Past
  // section, because Past was filtered out of a future-ordered page of
  // `getAll`. Past now arrives on its own, so the very first render carries it
  // — with no "Load more" click, and none needed.
  it('shows past meetings on first render however large the future calendar is', () => {
    mocks.upcoming = future(120);
    mocks.pages = [{ items: past(50), nextCursor: 'cursor_1' }];
    mocks.hasNextPage = true;

    render(<MeetingsContent />);

    expect(screen.getByText('Past meeting 0')).toBeInTheDocument();
    expect(screen.getByText('Past meeting 49')).toBeInTheDocument();
    // Nothing was clicked, and nothing had to be.
    expect(mocks.fetchNextPage).not.toHaveBeenCalled();
    // The future calendar is genuinely larger than a page — the fixture
    // reproduces the reported condition rather than dodging it.
    expect(screen.getByText('Future meeting 119')).toBeInTheDocument();
  });

  // The `.slice(0, 10)` this replaces dropped meetings 11..25 with no trace.
  it('renders every loaded past meeting, not the first ten', () => {
    mocks.pages = [{ items: past(25) }];

    render(<MeetingsContent />);

    expect(screen.getByText('Past meeting 0')).toBeInTheDocument();
    expect(screen.getByText('Past meeting 10')).toBeInTheDocument();
    expect(screen.getByText('Past meeting 24')).toBeInTheDocument();
  });

  // Past's own continuation control, walking Past's own cursor.
  it('offers a way past the page when the server reports more past meetings', () => {
    mocks.upcoming = future(120);
    mocks.pages = [{ items: past(50), nextCursor: 'cursor_1' }];
    mocks.hasNextPage = true;

    render(<MeetingsContent />);

    const continuation = screen.getByText(/more remain/i);
    expect(continuation).toBeInTheDocument();
    // Keep the 170-meeting fixture, but query its pagination controls locally
    // instead of computing accessible names for every meeting-card button.
    const loadMore = within(continuation.parentElement!).getByRole('button', {
      name: /load more/i,
    });

    fireEvent.click(loadMore);
    expect(mocks.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('renders a second past page alongside the first', () => {
    mocks.pages = [
      { items: past(2), nextCursor: 'cursor_1' },
      { items: [meeting('Older meeting', new Date(Date.now() - 40 * HOUR))] },
    ];

    render(<MeetingsContent />);

    expect(screen.getByText('Past meeting 0')).toBeInTheDocument();
    expect(screen.getByText('Older meeting')).toBeInTheDocument();
  });

  it('offers nothing more when the last past page is loaded', () => {
    mocks.upcoming = future(120);
    mocks.pages = [{ items: past(3) }];
    mocks.hasNextPage = false;

    render(<MeetingsContent />);

    expect(screen.getByText('Past meeting 2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /load more/i })).not.toBeInTheDocument();
  });
});

describe('meeting form time order', () => {
  beforeEach(() => {
    mocks.upcoming = [];
    mocks.pages = [];
    mocks.hasNextPage = false;
    mocks.create.mockClear();
    mocks.update.mockClear();
    // jsdom has no layout or scrolling API. Keep the real TimePicker interaction.
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
  });

  function chooseTime(label: string, option: string) {
    fireEvent.click(screen.getByRole('button', { name: new RegExp('^' + label + ',') }));
    fireEvent.click(screen.getByRole('option', { name: option }));
  }

  it.each(['9:00 AM', '10:00 AM'])(
    'blocks creating a meeting ending at %s and allows correction',
    (endLabel) => {
      const { container } = render(<MeetingsContent />);
      fireEvent.click(screen.getByRole('button', { name: /schedule meeting/i }));
      fireEvent.change(screen.getByPlaceholderText('e.g. Sprint Planning'), {
        target: { value: 'Planning' },
      });
      fireEvent.change(container.querySelector('input[type="date"]')!, {
        target: { value: '2026-12-01' },
      });
      chooseTime('Start time', '10:00 AM');
      chooseTime('End time', endLabel);
      expect(screen.getByRole('alert')).toHaveTextContent(
        'The end time must be after the start time.'
      );
      expect(screen.getByRole('group', { name: 'Meeting times' })).toHaveAccessibleDescription(
        'The end time must be after the start time.'
      );
      const create = screen.getByRole('button', { name: /^schedule$/i });
      expect(create).toBeDisabled();
      fireEvent.click(create);
      expect(mocks.create).not.toHaveBeenCalled();
      chooseTime('End time', '11:00 AM');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(create).toBeEnabled();
      fireEvent.click(create);
      expect(mocks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          startTime: new Date('2026-12-01T10:00'),
          endTime: new Date('2026-12-01T11:00'),
        })
      );
    }
  );

  it.each(['9:00 AM', '10:00 AM'])(
    'blocks saving an edit ending at %s and allows correction',
    (endLabel) => {
      mocks.upcoming = [
        { ...meeting('Planning', new Date('2026-12-01T10:00')), createdById: 'user_1' },
      ];
      render(<MeetingsContent />);
      fireEvent.click(screen.getByTitle('Edit'));
      chooseTime('End time', endLabel);
      expect(screen.getByRole('alert')).toHaveTextContent(
        'The end time must be after the start time.'
      );
      expect(screen.getByRole('group', { name: 'Meeting times' })).toHaveAccessibleDescription(
        'The end time must be after the start time.'
      );
      const save = screen.getByRole('button', { name: /save/i });
      expect(save).toBeDisabled();
      fireEvent.click(save);
      expect(mocks.update).not.toHaveBeenCalled();
      chooseTime('End time', '11:00 AM');
      expect(save).toBeEnabled();
      fireEvent.click(save);
      expect(mocks.update).toHaveBeenCalledOnce();
    }
  );

  it.each(['Dashboard', 'Meetings'])(
    '%s requires a later instant and clears the dates after creating an overnight meeting',
    (page) => {
      render(page === 'Dashboard' ? <DashboardContent /> : <MeetingsContent />);
      const openForm = () =>
        fireEvent.click(screen.getByRole('button', { name: /^schedule( meeting)?$/i }));
      openForm();
      fireEvent.change(screen.getByPlaceholderText('e.g. Sprint Planning'), {
        target: { value: 'Night shift' },
      });
      const start = screen.getByLabelText('Start date');
      const end = screen.getByLabelText('End date');
      fireEvent.change(start, { target: { value: '2028-02-28' } });
      expect(end).toHaveValue('2028-02-28');
      chooseTime('Start time', '11:30 PM');
      chooseTime('End time', '12:30 AM');
      const submit = screen.getByRole('button', { name: /^schedule$/i });
      expect(submit).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent(
        'The end time must be after the start time.'
      );
      expect(
        screen.getByRole('button', { name: 'End time, 12:30 AM' })
      ).toHaveAccessibleDescription('The end time must be after the start time.');
      fireEvent.change(end, { target: { value: '2028-02-27' } });
      expect(submit).toBeDisabled();
      expect(end).toHaveAttribute('aria-invalid', 'true');
      fireEvent.change(end, { target: { value: '2028-02-29' } });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(submit).toBeEnabled();
      fireEvent.click(submit);
      expect(mocks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          startTime: new Date('2028-02-28T23:30'),
          endTime: new Date('2028-02-29T00:30'),
          recurrence: null,
        })
      );
      openForm();
      expect(screen.getByLabelText('Start date')).toHaveValue('');
      expect(screen.getByLabelText('End date')).toHaveValue('');
    }
  );

  it.each([false, true])('preserves the local overnight dates on edit (moved %s)', (moved) => {
    const startTime = new Date('2028-12-31T23:38:15');
    const endTime = new Date('2029-01-01T00:43:15');
    mocks.upcoming = [
      {
        ...meeting('Late handover', startTime),
        endTime,
        recurrence: 'weekly',
        createdById: 'user_1',
      },
    ];
    render(<MeetingsContent />);
    fireEvent.click(screen.getByTitle('Edit'));
    const start = screen.getByLabelText('Start date');
    const end = screen.getByLabelText('End date');
    expect(start).toHaveValue('2028-12-31');
    expect(end).toHaveValue('2029-01-01');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    if (moved) {
      fireEvent.change(start, { target: { value: '2029-01-07' } });
      expect(end).toHaveValue('2029-01-08');
    }
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        startTime: moved ? new Date('2029-01-07T23:38') : startTime,
        endTime: moved ? new Date('2029-01-08T00:43') : endTime,
        recurrence: 'weekly',
      })
    );
  });
});

it('shows a retry action instead of an empty schedule when fetching fails', () => {
  mocks.failed = true;
  try {
    render(<MeetingsContent />);
    expect(screen.queryByText('No upcoming meetings')).not.toBeInTheDocument();
    expect(screen.queryByText(/0 upcoming/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mocks.retry).toHaveBeenCalledOnce();
  } finally {
    mocks.failed = false;
  }
});

it('names the affected meeting, lets the organizer cancel, and waits for confirmation', async () => {
  mocks.upcoming = [{ ...future(1)[0], title: 'Client review', createdById: 'user_1' }];
  render(<MeetingsContent />);
  const trigger = screen.getByRole('button', { name: 'Delete Client review' });
  fireEvent.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: 'Delete meeting?' });
  expect(dialog).toHaveTextContent('Client review');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  expect(mocks.remove).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('button', { name: 'Delete meeting' }));
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith({ id: 'Future meeting 0' });
  expect(mocks.refreshDetail).toHaveBeenCalledWith({ id: 'Future meeting 0' });
  expect(mocks.refreshSchedule).toHaveBeenCalledWith({ meetingId: 'Future meeting 0' });
});

it('offers attendees a schedule without organizer controls or a premature join action', () => {
  mocks.upcoming = [
    {
      ...future(1)[0],
      createdById: 'other',
      attendees: [{ user: { id: 'user_1', name: 'Member' } }],
    },
  ];
  render(<MeetingsContent />);
  expect(screen.getByRole('link', { name: 'View schedule' })).toHaveAttribute(
    'href',
    '/meetings/Future meeting 0#occurrences'
  );
  expect(screen.queryByTitle('Delete')).not.toBeInTheDocument();
  expect(screen.queryByTitle('Edit')).not.toBeInTheDocument();
  expect(screen.queryByText('Join call')).not.toBeInTheDocument();
});
