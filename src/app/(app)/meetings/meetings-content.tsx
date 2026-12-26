'use client';

import { useState, useMemo, useId, memo } from 'react';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import {
  Video,
  Plus,
  X,
  Loader2,
  Trash2,
  Clock,
  MapPin,
  Users,
  RefreshCw,
  Calendar,
  Pencil,
  Check,
  UserCheck,
  UserX,
  ChevronDown,
} from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { isAdmin } from '@/lib/authz';
import { QueryError } from '@/components/ui/query-error';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { PageHeader } from '@/components/ui/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { MeetingTimeFields, useMeetingTimes } from '@/components/meetings/meeting-time-fields';
import { trpc } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { computePunctuality } from '@/lib/meeting-occurrence';
import { format, isToday, isTomorrow } from 'date-fns';

const recurrenceLabels: Record<string, string> = {
  daily: 'Daily',
  weekly: 'Weekly',
  biweekly: 'Bi-weekly',
  monthly: 'Monthly',
};

type Deletion = { id: string; title: string; recurring: boolean; invited: number };

function refreshMeeting(utils: ReturnType<typeof trpc.useUtils>, id?: string) {
  void utils.meetings.getUpcoming.invalidate();
  void utils.meetings.getPast.invalidate();
  if (id) {
    void utils.meetings.getById.invalidate({ id });
    void utils.meetings.getOccurrences.invalidate({ meetingId: id });
    void utils.meetings.getAttendanceReport.invalidate({ meetingId: id });
  }
}

export function MeetingsContent() {
  const utils = trpc.useUtils();
  const upcomingQuery = trpc.meetings.getUpcoming.useQuery();
  const { data: upcoming, isLoading: loadingUpcoming } = upcomingQuery;
  const [deletion, setDeletion] = useState<Deletion | null>(null);
  // Past is retrieved server-side, one bounded page at a time, and paginates
  // independently of Upcoming (#44). It used to be derived client-side from
  // `getAll`, which is ordered furthest-future first: on a busy calendar every
  // early page was future-only, so the Past section stayed empty until the user
  // had paged through the whole future calendar.
  const {
    data: pastPages,
    isError: pastError,
    isFetchNextPageError,
    refetch: retryPast,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = trpc.meetings.getPast.useInfiniteQuery({}, { getNextPageParam: (last) => last.nextCursor });
  const {
    data: team,
    isError: teamError,
    refetch: retryTeam,
  } = trpc.meetings.memberOptions.useQuery();

  const deleteMeeting = trpc.meetings.delete.useMutation({
    onSuccess: (_, { id }) => {
      setDeletion(null);
      refreshMeeting(utils, id);
    },
  });
  const createMeeting = trpc.meetings.create.useMutation({
    onSuccess: () => {
      refreshMeeting(utils);
      setShowCreate(false);
    },
  });

  const [showCreate, setShowCreate] = useState(false);

  const pastMeetings = useMemo(() => pastPages?.pages.flatMap((p) => p.items) ?? [], [pastPages]);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="WORKSPACE"
        heading="Meetings"
        description={
          <>
            {upcoming && !upcomingQuery.isError && `${upcoming.length} upcoming · `}Schedule and
            manage your meetings.
          </>
        }
        actions={
          <Button size="lg" onClick={() => setShowCreate(true)}>
            <Plus className="h-4 w-4" /> Schedule Meeting
          </Button>
        }
      />

      <Dialog
        open={deletion !== null}
        onOpenChange={(open) => {
          if (!open && !deleteMeeting.isPending) {
            setDeletion(null);
            deleteMeeting.reset();
          }
        }}
      >
        <DialogContent showCloseButton={!deleteMeeting.isPending}>
          <DialogHeader>
            <DialogTitle>
              {deletion?.recurring ? 'Delete meeting series?' : 'Delete meeting?'}
            </DialogTitle>
            <DialogDescription className="break-words">
              This will remove {deletion?.recurring ? 'all occurrences of ' : ''}“{deletion?.title}”
              for everyone invited ({deletion?.invited}). You can’t undo this.
            </DialogDescription>
          </DialogHeader>
          {deleteMeeting.isError && (
            <p role="alert" className="text-sm text-destructive">
              The meeting could not be deleted. Try again.
            </p>
          )}
          <DialogFooter>
            <Button
              size="touch"
              variant="outline"
              disabled={deleteMeeting.isPending}
              onClick={() => {
                setDeletion(null);
                deleteMeeting.reset();
              }}
            >
              Cancel
            </Button>
            <Button
              size="touch"
              variant="destructive"
              disabled={deleteMeeting.isPending}
              onClick={() => deletion && deleteMeeting.mutate({ id: deletion.id })}
            >
              {deleteMeeting.isPending
                ? 'Deleting…'
                : deletion?.recurring
                  ? 'Delete series'
                  : 'Delete meeting'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {teamError && <QueryError subject="meeting attendees" onRetry={() => void retryTeam()} />}
      {showCreate && createMeeting.isError && (
        <p role="alert" className="text-sm text-destructive">
          We couldn’t schedule the meeting. Check the details and try again.
        </p>
      )}
      {/* Create form */}
      {showCreate && (
        <CreateMeetingForm
          onSubmit={createMeeting.mutate}
          onClose={() => setShowCreate(false)}
          isPending={createMeeting.isPending}
          team={team}
        />
      )}

      {/* Upcoming meetings */}
      <div>
        <h2 className="font-display text-[15px] font-semibold text-foreground mb-3 flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-primary/10">
            <Calendar className="h-3.5 w-3.5 text-primary" />
          </div>
          Upcoming
        </h2>
        {upcomingQuery.isError ? (
          <QueryError subject="upcoming meetings" onRetry={() => void upcomingQuery.refetch()} />
        ) : loadingUpcoming ? (
          <div className="space-y-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-20 w-full rounded-xl" />
            ))}
          </div>
        ) : !upcoming?.length ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border py-16">
            <Video className="h-10 w-10 text-muted-foreground/20" />
            <p className="mt-3 text-sm text-muted-foreground">No upcoming meetings</p>
            <button
              onClick={() => setShowCreate(true)}
              className="mt-3 text-xs font-medium text-primary hover:underline"
            >
              Schedule one
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            {upcoming.map((m) => (
              <MeetingCard key={m.id} meeting={m} onDelete={setDeletion} team={team} />
            ))}
          </div>
        )}
      </div>

      {/* Past meetings — their own server-side query and their own cursor, so
          the first page holds past meetings however large the future calendar
          is, and paging through them leaves Upcoming untouched. */}
      {pastError && (
        <QueryError
          subject="past meetings"
          onRetry={() => void (isFetchNextPageError ? fetchNextPage() : retryPast())}
        />
      )}
      {(pastMeetings.length > 0 || hasNextPage) && (
        <div>
          <h2 className="font-display text-[15px] font-semibold text-muted-foreground mb-3 flex items-center gap-2">
            <div className="flex h-6 w-6 items-center justify-center rounded-md bg-secondary">
              <Clock className="h-3.5 w-3.5 text-muted-foreground" />
            </div>
            Past
          </h2>
          <div className="space-y-2">
            {pastMeetings.map((m) => (
              <MeetingCard key={m.id} meeting={m} onDelete={setDeletion} isPast />
            ))}
          </div>
          {hasNextPage && !pastError && (
            <div className="mt-3 flex flex-col items-center gap-1.5">
              <p className="text-xs text-muted-foreground">
                {pastMeetings.length} past meetings loaded — more remain.
              </p>
              <button
                onClick={() => fetchNextPage()}
                disabled={isFetchingNextPage}
                className="flex items-center gap-1.5 rounded-lg border border-border px-4 py-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-50"
              >
                {isFetchingNextPage ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
                Load more
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const CreateMeetingForm = memo(function CreateMeetingForm({
  onSubmit,
  onClose,
  isPending,
  team,
}: {
  onSubmit: (input: {
    title: string;
    description?: string;
    startTime: Date;
    endTime: Date;
    location?: string;
    recurrence: 'daily' | 'weekly' | 'biweekly' | 'monthly' | null;
    attendeeIds: string[];
  }) => void;
  onClose: () => void;
  isPending: boolean;
  team?: Array<{ id: string; name: string; avatar: string | null }>;
}) {
  const formId = useId();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const times = useMeetingTimes();
  const [location, setLocation] = useState('');
  const [recurrence, setRecurrence] = useState<'daily' | 'weekly' | 'biweekly' | 'monthly' | ''>(
    ''
  );
  const [attendeeIds, setAttendeeIds] = useState<string[]>([]);

  const handleCreate = () => {
    if (!title.trim() || !times.range) return;
    onSubmit({
      title: title.trim(),
      description: description.trim() || undefined,
      ...times.range,
      location: location || undefined,
      recurrence: recurrence || null,
      attendeeIds,
    });
  };

  return (
    <Card className="border-primary/20">
      <CardContent className="p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <Video className="h-4 w-4 text-primary" /> New Meeting
          </h3>
          <Button variant="ghost" size="icon" aria-label="Close meeting form" onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label
              htmlFor={formId + '-title'}
              className="block text-xs font-medium text-foreground mb-1"
            >
              Title *
            </label>
            <input
              id={formId + '-title'}
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Sprint Planning"
              className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>
          <div>
            <label
              htmlFor={formId + '-location'}
              className="block text-xs font-medium text-foreground mb-1"
            >
              Location
            </label>
            <input
              id={formId + '-location'}
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              placeholder="Google Meet, Zoom, Office..."
              className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>
        </div>

        <div>
          <label
            htmlFor={formId + '-description'}
            className="block text-xs font-medium text-foreground mb-1"
          >
            Description
          </label>
          <input
            id={formId + '-description'}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What's this meeting about?"
            className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
          />
        </div>

        <MeetingTimeFields {...times.fields} />

        {/* Recurrence */}
        <div>
          <label className="block text-xs font-medium text-foreground mb-1.5">Repeat</label>
          <div className="flex flex-wrap gap-1.5">
            {[
              { value: '' as const, label: 'One-time' },
              { value: 'daily' as const, label: 'Daily' },
              { value: 'weekly' as const, label: 'Weekly' },
              { value: 'biweekly' as const, label: 'Bi-weekly' },
              { value: 'monthly' as const, label: 'Monthly' },
            ].map((opt) => (
              <button
                key={opt.value}
                aria-pressed={recurrence === opt.value}
                onClick={() => setRecurrence(opt.value)}
                className={cn(
                  'rounded-lg px-3 py-1.5 text-[11px] font-medium transition-colors',
                  recurrence === opt.value
                    ? 'bg-foreground text-background'
                    : 'bg-secondary text-muted-foreground hover:text-foreground'
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* Attendees */}
        {team && (
          <div>
            <label className="block text-xs font-medium text-foreground mb-1.5">
              Attendees ({attendeeIds.length} selected)
            </label>
            <div className="flex flex-wrap gap-1.5">
              {team.map((m) => (
                <button
                  key={m.id}
                  aria-pressed={attendeeIds.includes(m.id)}
                  onClick={() =>
                    setAttendeeIds((prev) =>
                      prev.includes(m.id) ? prev.filter((id) => id !== m.id) : [...prev, m.id]
                    )
                  }
                  className={cn(
                    'flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition-colors',
                    attendeeIds.includes(m.id)
                      ? 'bg-primary/10 text-primary ring-1 ring-primary/20'
                      : 'bg-secondary text-muted-foreground hover:text-foreground'
                  )}
                >
                  <Avatar className="h-4 w-4">
                    <AvatarImage src={m.avatar ?? undefined} />
                    <AvatarFallback className="text-[6px] bg-muted">{m.name[0]}</AvatarFallback>
                  </Avatar>
                  {m.name.split(' ')[0]}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            onClick={onClose}
            className="rounded-xl px-4 py-2 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            Cancel
          </button>
          <button
            onClick={handleCreate}
            disabled={!title.trim() || !times.range || isPending}
            className="flex items-center gap-1.5 rounded-xl bg-primary px-5 py-2 text-xs font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-40 transition-colors"
          >
            {isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
            Schedule
          </button>
        </div>
      </CardContent>
    </Card>
  );
});

const MeetingCard = memo(function MeetingCard({
  meeting,
  onDelete,
  isPast,
  team,
}: {
  meeting: {
    id: string;
    createdById: string | null;
    title: string;
    description: string | null;
    startTime: Date;
    endTime: Date;
    location: string | null;
    recurrence: string | null;
    attendees: Array<{
      joinedAt?: Date | null;
      user: { id: string; name: string; avatar: string | null };
    }>;
  };
  onDelete: (meeting: Deletion) => void;
  isPast?: boolean;
  team?: Array<{ id: string; name: string; avatar: string | null }>;
}) {
  const utils = trpc.useUtils();
  const { data: session } = useSession();
  const formId = useId();
  const currentUserId = session?.user?.id;
  const canManage =
    isAdmin(session?.user?.role) || (currentUserId && meeting.createdById === currentUserId);
  const [isEditing, setIsEditing] = useState(false);
  const [showAttendance, setShowAttendance] = useState(false);
  const [renderedAt] = useState(() => Date.now());

  const [eTitle, setETitle] = useState('');
  const [eDesc, setEDesc] = useState('');
  const times = useMeetingTimes();
  const [eLoc, setELoc] = useState('');
  const [eRecurrence, setERecurrence] = useState<'daily' | 'weekly' | 'biweekly' | 'monthly' | ''>(
    ''
  );
  const [eAttendees, setEAttendees] = useState<string[]>([]);

  const updateMeeting = trpc.meetings.update.useMutation({
    onSuccess: (_, { id }) => {
      refreshMeeting(utils, id);
      setIsEditing(false);
    },
  });

  // Memoize the derived occurrence dates so they keep a stable identity across
  // re-renders (these feed the attendance computation below).
  const start = useMemo(() => new Date(meeting.startTime), [meeting.startTime]);
  const end = useMemo(() => new Date(meeting.endTime), [meeting.endTime]);

  // Precompute per-attendee punctuality once per attendee/occurrence change
  // instead of on every render of the attendance panel.
  const attendanceRows = useMemo(
    () =>
      meeting.attendees.map((a) => {
        const joined = !!a.joinedAt;
        const joinedAt = joined ? new Date(a.joinedAt as Date) : null;
        // Use the shared helper so recurring meetings compare against the
        // actual occurrence start, not the original meeting startTime.
        const p = computePunctuality(
          { startTime: start, recurrence: meeting.recurrence },
          joinedAt
        );
        const punctuality = p
          ? { label: p.label, tone: p.isOnTime ? 'text-success' : 'text-warning' }
          : null;
        return { user: a.user, joined, joinedAt, punctuality };
      }),
    [meeting.attendees, meeting.recurrence, start]
  );

  const startEdit = () => {
    setETitle(meeting.title);
    setEDesc(meeting.description || '');
    times.reset({ startTime: start, endTime: end });
    setELoc(meeting.location || '');
    setERecurrence((meeting.recurrence as typeof eRecurrence) || '');
    setEAttendees(meeting.attendees.map((a) => a.user.id));
    setIsEditing(true);
  };

  const handleSave = () => {
    if (!eTitle.trim() || !times.range) return;
    updateMeeting.mutate({
      id: meeting.id,
      title: eTitle.trim(),
      description: eDesc.trim() || null,
      ...times.range,
      location: eLoc || null,
      recurrence: eRecurrence || null,
      attendeeIds: eAttendees,
    });
  };

  if (isEditing) {
    return (
      <Card className="border-primary/20">
        <CardContent className="p-4 space-y-3">
          {updateMeeting.isError && (
            <p role="alert" className="text-sm text-destructive">
              We couldn’t save the changes. Check the details and try again.
            </p>
          )}
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-foreground">Edit Meeting</h3>
            <button
              aria-label="Close meeting editor"
              onClick={() => setIsEditing(false)}
              className="text-muted-foreground hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor={formId + '-title'}
                className="block text-[10px] font-medium text-foreground mb-1"
              >
                Title
              </label>
              <input
                id={formId + '-title'}
                value={eTitle}
                onChange={(e) => setETitle(e.target.value)}
                className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground focus:border-primary focus:outline-none"
              />
            </div>
            <div>
              <label
                htmlFor={formId + '-location'}
                className="block text-[10px] font-medium text-foreground mb-1"
              >
                Location
              </label>
              <input
                id={formId + '-location'}
                value={eLoc}
                onChange={(e) => setELoc(e.target.value)}
                placeholder="Google Meet..."
                className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
              />
            </div>
          </div>
          <MeetingTimeFields {...times.fields} />
          <div>
            <label className="block text-[10px] font-medium text-foreground mb-1">Repeat</label>
            <div className="flex flex-wrap gap-1">
              {[
                { value: '' as const, label: 'Once' },
                { value: 'daily' as const, label: 'Daily' },
                { value: 'weekly' as const, label: 'Weekly' },
                { value: 'biweekly' as const, label: 'Bi-wk' },
                { value: 'monthly' as const, label: 'Monthly' },
              ].map((opt) => (
                <button
                  key={opt.value}
                  aria-pressed={eRecurrence === opt.value}
                  onClick={() => setERecurrence(opt.value)}
                  className={cn(
                    'rounded-md px-2 py-1 text-[10px] font-medium transition-colors',
                    eRecurrence === opt.value
                      ? 'bg-foreground text-background'
                      : 'bg-secondary text-muted-foreground hover:text-foreground'
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          {team && (
            <div>
              <label className="block text-[10px] font-medium text-foreground mb-1">
                Attendees
              </label>
              <div className="flex flex-wrap gap-1">
                {team.map((m) => (
                  <button
                    key={m.id}
                    aria-pressed={eAttendees.includes(m.id)}
                    onClick={() =>
                      setEAttendees((prev) =>
                        prev.includes(m.id) ? prev.filter((id) => id !== m.id) : [...prev, m.id]
                      )
                    }
                    className={cn(
                      'rounded-md px-2 py-0.5 text-[10px] font-medium transition-colors',
                      eAttendees.includes(m.id)
                        ? 'bg-primary/10 text-primary'
                        : 'bg-secondary text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {m.name.split(' ')[0]}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button
              onClick={() => setIsEditing(false)}
              className="rounded-lg px-3 py-1.5 text-[11px] font-medium text-muted-foreground hover:text-foreground"
            >
              Cancel
            </button>
            <button
              onClick={handleSave}
              disabled={!eTitle.trim() || !times.range || updateMeeting.isPending}
              className="flex items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-[11px] font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-40 transition-colors"
            >
              {updateMeeting.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : null} Save
            </button>
          </div>
        </CardContent>
      </Card>
    );
  }

  const hasStarted = renderedAt >= start.getTime();
  const dateLabel = isToday(start)
    ? 'Today'
    : isTomorrow(start)
      ? 'Tomorrow'
      : format(start, 'EEE, MMM d');

  const joinedCount = meeting.attendees.filter((a) => a.joinedAt).length;
  const totalCount = meeting.attendees.length;

  return (
    <div
      className={cn(
        'rounded-xl border border-border-subtle bg-card transition-colors hover:border-border'
      )}
    >
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3 p-4 lg:flex lg:gap-4">
        <div className="shrink-0 w-20 text-center">
          <p
            className={cn('text-xs font-medium', isPast ? 'text-muted-foreground' : 'text-primary')}
          >
            {dateLabel}
          </p>
          <p className="font-display text-lg font-bold text-foreground leading-tight">
            {format(start, 'h:mm')}
          </p>
          <p className="text-[10px] text-muted-foreground">
            {format(start, 'a')} – {format(end, 'h:mm a')}
          </p>
        </div>

        <div className="hidden h-10 w-px bg-border lg:block" />

        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href={`/meetings/${meeting.id}`}
              className={cn(
                'min-w-0 wrap-anywhere text-sm font-semibold hover:underline',
                isPast ? 'text-muted-foreground' : 'text-foreground'
              )}
              title="View meeting & attendance report"
            >
              {meeting.title}
            </Link>
            {meeting.recurrence && (
              <span className="rounded-md bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-foreground shrink-0 flex items-center gap-0.5">
                <RefreshCw className="h-2.5 w-2.5" />
                {recurrenceLabels[meeting.recurrence] || meeting.recurrence}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 mt-1 text-xs text-muted-foreground">
            {meeting.location && (
              <span className="flex min-w-0 items-center gap-1 wrap-anywhere">
                <MapPin className="h-3 w-3" />
                {meeting.location}
              </span>
            )}
            <button
              onClick={() => setShowAttendance((v) => !v)}
              aria-expanded={showAttendance}
              className="flex min-h-11 items-center gap-1 hover:text-foreground transition-colors"
              title="Show attendance"
            >
              <Users className="h-3 w-3" />
              {hasStarted ? `${joinedCount}/${totalCount} joined` : `${totalCount} invited`}
              <ChevronDown
                className={cn('h-3 w-3 transition-transform', showAttendance && 'rotate-180')}
              />
            </button>
          </div>
          {meeting.description && (
            <p className="text-xs text-muted-foreground mt-1 truncate">{meeting.description}</p>
          )}
        </div>

        <div className="hidden lg:flex -space-x-1.5 shrink-0">
          {meeting.attendees.slice(0, 4).map((a) => {
            const joined = !!a.joinedAt;
            return (
              <div key={a.user.id} className="relative">
                <Avatar
                  className={cn(
                    'h-7 w-7 border-2 transition-colors',
                    joined ? 'border-success' : 'border-card'
                  )}
                  title={
                    joined
                      ? `${a.user.name} · joined ${format(new Date(a.joinedAt!), 'h:mm a')}`
                      : `${a.user.name} · not joined`
                  }
                >
                  <AvatarImage src={a.user.avatar ?? undefined} />
                  <AvatarFallback className="text-[9px] bg-secondary font-medium">
                    {a.user.name[0]}
                  </AvatarFallback>
                </Avatar>
                {joined && (
                  <div className="absolute -bottom-0.5 -right-0.5 flex h-3 w-3 items-center justify-center rounded-full bg-success ring-2 ring-card">
                    <Check className="h-2 w-2 text-success-foreground" strokeWidth={3} />
                  </div>
                )}
              </div>
            );
          })}
          {meeting.attendees.length > 4 && (
            <div className="flex h-7 w-7 items-center justify-center rounded-full border-2 border-card bg-secondary text-[9px] font-semibold text-muted-foreground">
              +{meeting.attendees.length - 4}
            </div>
          )}
        </div>

        <div className="col-span-full flex shrink-0 flex-wrap items-center justify-end gap-2">
          {!isPast && meeting.attendees.some((a) => a.user.id === currentUserId) && (
            <Link
              href={`/meetings/${meeting.id}#occurrences`}
              className={buttonVariants({ size: 'touch' })}
            >
              <Calendar className="size-4" /> View schedule
            </Link>
          )}
          {canManage && (
            <>
              <Button
                variant="ghost"
                size="touch"
                onClick={startEdit}
                title="Edit"
                aria-label={`Edit ${meeting.title}`}
              >
                <Pencil />
              </Button>
              <Button
                variant="ghost"
                size="touch"
                className="text-destructive"
                onClick={() =>
                  onDelete({
                    id: meeting.id,
                    title: meeting.title,
                    recurring: !!meeting.recurrence,
                    invited: totalCount,
                  })
                }
                title="Delete"
                aria-label={`Delete ${meeting.title}`}
              >
                <Trash2 />
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Expandable attendance panel */}
      {showAttendance && (
        <div className="border-t border-border/60 px-4 pb-4 pt-3">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">
            Attendance {hasStarted && `· ${joinedCount} of ${totalCount} joined`}
          </p>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {attendanceRows.map(({ user, joined, joinedAt, punctuality }) => {
              return (
                <div
                  key={user.id}
                  className={cn(
                    'flex items-center gap-2.5 rounded-lg border px-2.5 py-1.5',
                    joined ? 'border-success/20 bg-success/5' : 'border-border/60 bg-background/50'
                  )}
                >
                  <Avatar className="h-6 w-6">
                    <AvatarImage src={user.avatar ?? undefined} />
                    <AvatarFallback className="text-[9px] bg-secondary font-medium">
                      {user.name[0]}
                    </AvatarFallback>
                  </Avatar>
                  <p className="flex-1 text-xs font-medium text-foreground truncate">{user.name}</p>
                  {joined ? (
                    <>
                      <span
                        className={cn('text-[10px] font-medium tabular-nums', punctuality?.tone)}
                      >
                        {punctuality?.label}
                      </span>
                      <span className="text-[10px] text-muted-foreground tabular-nums">
                        {format(joinedAt!, 'h:mm a')}
                      </span>
                      <UserCheck className="h-3 w-3 text-success shrink-0" />
                    </>
                  ) : (
                    <>
                      <span className="text-[10px] text-muted-foreground">
                        {hasStarted ? (isPast ? 'did not join' : 'not joined yet') : 'invited'}
                      </span>
                      <UserX className="h-3 w-3 text-muted-foreground/60 shrink-0" />
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
});
