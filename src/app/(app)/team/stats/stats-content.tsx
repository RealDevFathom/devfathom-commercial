'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  AlertCircle,
  Info,
  TrendingUp,
  TrendingDown,
  Minus,
  CheckCircle2,
  Clock,
  Activity,
  Trophy,
  Timer,
  MessageSquare,
  Users as UsersIcon,
  Crown,
  Flame,
  Sparkles,
  Target,
  Zap,
  ChevronDown,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { PageHeader } from '@/components/ui/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { useEntitlements } from '@/components/entitlements-provider';
import { trpc } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { monthDayFormat } from '@/lib/team/leave-dates';
import { formatDistanceToNow } from 'date-fns';

/* ============================================
   Lazy recharts loader — keeps the recharts bundle
   out of the eager/SSR path. The library is fetched
   in a separate chunk on the client after mount, and
   the real recharts components are used (so recharts'
   child-type introspection keeps working).
   ============================================ */
function useRecharts() {
  const [recharts, setRecharts] = useState<typeof import('recharts') | null>(null);
  useEffect(() => {
    let active = true;
    void import('recharts').then((mod) => {
      if (active) setRecharts(mod);
    });
    return () => {
      active = false;
    };
  }, []);
  return recharts;
}

/* ============================================
   Hoisted constant lookup objects
   ============================================ */
const KPI_TONES: Record<string, string> = {
  emerald: 'bg-success/10 text-success',
  blue: 'bg-muted text-foreground',
  amber: 'bg-warning/10 text-warning',
  violet: 'bg-muted text-foreground',
  muted: 'bg-muted text-muted-foreground',
};

const STAT_TONES: Record<string, string> = {
  emerald: 'text-success',
  blue: 'text-foreground',
  amber: 'text-warning',
  violet: 'text-foreground',
  muted: 'text-muted-foreground',
};

function useMetricSources() {
  const { enabledModules } = useEntitlements();
  const projects = enabledModules.includes('projects');
  const meetings = enabledModules.includes('meetings');
  const notes = enabledModules.includes('notes');
  const collaboration =
    notes && projects ? 'notes + comments' : notes ? 'notes' : projects ? 'comments' : undefined;
  return { projects, meetings, collaboration, hasMetrics: projects || meetings || notes };
}

export function TeamStatsContent() {
  const { projects, meetings, collaboration, hasMetrics } = useMetricSources();
  const stats = trpc.teamStats.getAll.useQuery(undefined, {
    staleTime: 60_000, // 1 minute — batch is ~500ms so don't re-fetch on every navigation
  });
  const [showAllAlerts, setShowAllAlerts] = useState(false);

  if (stats.isLoading) return <StatsSkeleton />;

  if (stats.isError || !stats.data) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-center animate-fade-in">
        <AlertCircle className="h-12 w-12 text-muted-foreground/30" />
        <h3 className="mt-4 font-display text-lg font-semibold text-foreground">
          Unable to load team stats
        </h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {stats.error?.message ?? 'The server returned no team statistics.'}
        </p>
      </div>
    );
  }

  const { members, alerts, velocity, leaderboards, totals } = stats.data;

  const weekDelta = totals.teamCompletedThisWeek - totals.teamCompletedLastWeek;
  const weekDeltaPct =
    totals.teamCompletedLastWeek > 0
      ? Math.round((weekDelta / totals.teamCompletedLastWeek) * 100)
      : null;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="FIRM"
        heading="Team Insights"
        description={
          projects
            ? 'How the team is performing this week. Workload, velocity, and pulse in one place.'
            : 'Team members and recent activity.'
        }
      />

      {/* Top KPI strip — team-level totals */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {projects && (
          <>
            {' '}
            <KpiCard
              icon={CheckCircle2}
              label="Completed this week"
              value={totals.teamCompletedThisWeek}
              delta={weekDeltaPct}
              tone="emerald"
            />
            <KpiCard
              icon={Activity}
              label="Open tasks"
              value={totals.teamOpenTasks}
              tone="blue"
              subtitle={`${totals.teamMembers - totals.membersWithNoTasks}/${totals.teamMembers} with active work`}
            />
            <KpiCard
              icon={Clock}
              label="Overdue"
              value={totals.teamOverdue}
              tone={totals.teamOverdue > 0 ? 'amber' : 'muted'}
            />
          </>
        )}
        <KpiCard
          icon={UsersIcon}
          label="Team size"
          value={totals.teamMembers}
          tone="violet"
          subtitle={
            !projects
              ? undefined
              : totals.membersWithNoTasks > 0
                ? `${totals.membersWithNoTasks} idle`
                : 'everyone has work'
          }
        />
      </div>

      {/* Alerts banner — only if there's something to show */}
      {alerts.length > 0 && (
        <Card className="border-warning/20 bg-warning/[0.02]">
          <CardHeader className="pb-3">
            <CardTitle className="text-[13px] font-semibold uppercase tracking-wider text-warning flex items-center gap-2">
              <AlertTriangle className="h-3.5 w-3.5" />
              Heads-up · {alerts.length}{' '}
              {alerts.length === 1 ? 'thing needs attention' : 'things need attention'}
            </CardTitle>
          </CardHeader>
          <CardContent className="pt-0">
            <div className="space-y-1.5">
              {(showAllAlerts ? alerts : alerts.slice(0, 8)).map((alert, i) => (
                <AlertRow key={`${alert.userId}-${alert.kind}-${i}`} alert={alert} />
              ))}
            </div>
            {alerts.length > 8 && (
              <button
                type="button"
                onClick={() => setShowAllAlerts((v) => !v)}
                className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] font-medium text-warning transition-colors hover:bg-warning/5"
                aria-expanded={showAllAlerts}
              >
                {showAllAlerts ? 'Show less' : `Show ${alerts.length - 8} more`}
                <ChevronDown
                  className={cn('h-3.5 w-3.5 transition-transform', showAllAlerts && 'rotate-180')}
                />
              </button>
            )}
          </CardContent>
        </Card>
      )}

      {/* Team velocity chart — 30 day completion trend */}
      {projects && (
        <Card className="border-border/60">
          <CardHeader className="pb-2">
            <CardTitle className="text-[15px] font-semibold flex items-center gap-2 text-foreground">
              <div className="flex h-6 w-6 items-center justify-center rounded-md bg-success/10">
                <TrendingUp className="h-3.5 w-3.5 text-success" />
              </div>
              Team velocity · last 30 days
            </CardTitle>
            <p className="text-xs text-muted-foreground pl-8">
              Tasks moved to Done per day across the whole team
            </p>
          </CardHeader>
          <CardContent className="pl-4 pr-6 pb-6">
            <VelocityChart velocity={velocity} />
          </CardContent>
        </Card>
      )}

      {/* Workload distribution + Leaderboards side-by-side */}
      {hasMetrics && (
        <div className={cn('grid grid-cols-1 gap-5', projects && 'lg:grid-cols-5')}>
          {projects && (
            <Card className="lg:col-span-3 border-border/60">
              <CardHeader className="pb-2">
                <CardTitle className="text-[15px] font-semibold flex items-center gap-2 text-foreground">
                  <div className="flex h-6 w-6 items-center justify-center rounded-md bg-muted">
                    <Target className="h-3.5 w-3.5 text-foreground" />
                  </div>
                  Workload distribution
                </CardTitle>
                <p className="text-xs text-muted-foreground pl-8">
                  Open tasks per member · imbalances are easy to spot here
                </p>
              </CardHeader>
              <CardContent className="pl-4 pr-6 pb-6">
                <WorkloadChart members={members} />
              </CardContent>
            </Card>
          )}

          {/* Leaderboards */}
          <div className={cn('space-y-4', projects && 'lg:col-span-2')}>
            {projects && (
              <LeaderboardCard
                title="Top completer"
                subtitle="this week"
                icon={Trophy}
                iconColor="text-warning bg-warning/10"
                members={leaderboards.topCompleter}
                valueKey="completedThisWeek"
                valueLabel="done"
              />
            )}
            {meetings && (
              <LeaderboardCard
                title="Best punctuality"
                subtitle="meetings on time"
                icon={Timer}
                iconColor="text-foreground bg-muted"
                members={leaderboards.bestPunctuality}
                valueKey="onTimePercent"
                valueLabel="%"
              />
            )}
            {projects && (
              <LeaderboardCard
                title="Fastest cycle"
                subtitle="avg time to Done"
                icon={Zap}
                iconColor="text-foreground bg-muted"
                members={leaderboards.fastestCycle}
                valueKey="avgCycleTimeDays"
                valueLabel="d"
                lowerIsBetter
              />
            )}
            {collaboration && (
              <LeaderboardCard
                title="Most collaborative"
                subtitle={collaboration}
                icon={MessageSquare}
                iconColor="text-success bg-success/10"
                members={leaderboards.mostCollaborative}
                valueKey="collab"
                valueLabel=""
              />
            )}
          </div>
        </div>
      )}

      {/* Per-member cards */}
      <div>
        <h2 className="font-display text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">
          Individual stats
        </h2>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {members.map((m) => (
            <MemberStatsCard key={m.userId} stats={m} />
          ))}
        </div>
      </div>
    </div>
  );
}

/* ============================================
   Team velocity chart (lazy recharts)
   ============================================ */
function VelocityChart({ velocity }: { velocity: { date: string; count: number }[] }) {
  const R = useRecharts();
  if (!R) return <Skeleton className="h-[180px] w-full" />;
  const { ResponsiveContainer, LineChart, Line, Tooltip, XAxis, YAxis, CartesianGrid } = R;
  return (
    <ResponsiveContainer width="100%" height={180}>
      <LineChart data={velocity}>
        <CartesianGrid strokeDasharray="3 3" stroke="currentColor" strokeOpacity={0.08} />
        <XAxis
          dataKey="date"
          tickFormatter={(d) => monthDayFormat.format(new Date(d))}
          interval={4}
          stroke="currentColor"
          fontSize={11}
          tick={{ fill: 'var(--text-muted)' }}
        />
        <YAxis
          allowDecimals={false}
          stroke="currentColor"
          fontSize={11}
          tick={{ fill: 'var(--text-muted)' }}
          width={24}
        />
        <Tooltip
          cursor={{ stroke: 'var(--border)', strokeWidth: 1, strokeDasharray: '3 3' }}
          contentStyle={{
            background: 'var(--popover)',
            border: '1px solid var(--border)',
            borderRadius: 8,
            fontSize: 12,
            color: 'var(--popover-foreground)',
          }}
          labelStyle={{ color: 'var(--popover-foreground)', fontWeight: 600 }}
          itemStyle={{ color: 'var(--popover-foreground)' }}
          labelFormatter={(d) =>
            typeof d === 'string' || typeof d === 'number'
              ? new Date(d).toLocaleDateString('en-US', {
                  weekday: 'short',
                  month: 'short',
                  day: 'numeric',
                  timeZone: 'UTC',
                })
              : ''
          }
          formatter={(value) => [String(value), 'completed']}
        />
        <Line
          type="monotone"
          dataKey="count"
          stroke="var(--success)"
          strokeWidth={2.5}
          dot={{ r: 0 }}
          activeDot={{ r: 4, fill: 'var(--success)' }}
        />
      </LineChart>
    </ResponsiveContainer>
  );
}

/* ============================================
   Workload distribution chart (lazy recharts)
   ============================================ */
function WorkloadChart({
  members,
}: {
  members: { userId: string; name: string; openTasks: number }[];
}) {
  const R = useRecharts();
  // Sort once; a stable array identity also avoids re-feeding the chart each render.
  const sorted = useMemo(() => [...members].sort((a, b) => b.openTasks - a.openTasks), [members]);
  if (!R)
    return <Skeleton className="w-full" style={{ height: Math.max(180, members.length * 32) }} />;
  const { ResponsiveContainer, BarChart, Bar, Cell, Tooltip, XAxis, YAxis, CartesianGrid } = R;
  return (
    <ResponsiveContainer width="100%" height={Math.max(180, members.length * 32)}>
      <BarChart data={sorted} layout="vertical" margin={{ left: 8, right: 30, top: 4, bottom: 4 }}>
        <CartesianGrid
          strokeDasharray="3 3"
          stroke="currentColor"
          strokeOpacity={0.08}
          horizontal={false}
        />
        <XAxis
          type="number"
          stroke="currentColor"
          fontSize={11}
          tick={{ fill: 'var(--text-muted)' }}
          allowDecimals={false}
        />
        <YAxis
          type="category"
          dataKey="name"
          stroke="currentColor"
          fontSize={11}

          width={90}
          tick={{ fontSize: 11, fill: 'var(--text-muted)' }}
          tickFormatter={(name: string) => name.split(' ')[0]}
        />
        <Tooltip
          cursor={{ fill: 'var(--muted)' }}
          contentStyle={{
            background: 'var(--popover)',
            border: '1px solid var(--border)',
            borderRadius: 8,
            fontSize: 12,
            color: 'var(--popover-foreground)',
          }}
          labelStyle={{ color: 'var(--popover-foreground)', fontWeight: 600 }}
          itemStyle={{ color: 'var(--popover-foreground)' }}
          formatter={(value) => [String(value), 'open tasks']}
        />
        <Bar dataKey="openTasks" radius={[0, 6, 6, 0]}>
          {sorted.map((m) => (
            <Cell
              key={m.userId}
              fill={
                m.openTasks === 0
                  ? 'var(--text-muted)'
                  : m.openTasks > 10
                    ? 'var(--warning)'
                    : 'var(--chart-1)'
              }
            />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

/* ============================================
   KPI card — top strip
   ============================================ */
function KpiCard({
  icon: Icon,
  label,
  value,
  delta,
  subtitle,
  tone,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: number;
  delta?: number | null;
  subtitle?: string;
  tone: 'emerald' | 'blue' | 'amber' | 'violet' | 'muted';
}) {
  return (
    <Card className="border-border/60">
      <CardContent className="p-5">
        <div className="flex items-start justify-between">
          <div className="min-w-0">
            <p className="text-[13px] font-medium text-muted-foreground">{label}</p>
            <p className="mt-1 font-display text-3xl font-bold tracking-tight tabular-nums text-foreground">
              {value}
            </p>
            {delta !== undefined && delta !== null && (
              <div className="mt-1 flex items-center gap-1 text-xs">
                {delta > 0 ? (
                  <>
                    <TrendingUp className="h-3 w-3 text-success" />
                    <span className="font-medium text-success">+{delta}%</span>
                    <span className="text-muted-foreground">vs last week</span>
                  </>
                ) : delta < 0 ? (
                  <>
                    <TrendingDown className="h-3 w-3 text-warning" />
                    <span className="font-medium text-warning">{delta}%</span>
                    <span className="text-muted-foreground">vs last week</span>
                  </>
                ) : (
                  <>
                    <Minus className="h-3 w-3 text-muted-foreground" />
                    <span className="text-muted-foreground">no change</span>
                  </>
                )}
              </div>
            )}
            {subtitle && !delta && (
              <p className="mt-1 text-[11px] text-muted-foreground">{subtitle}</p>
            )}
          </div>
          <div
            className={cn(
              'flex h-10 w-10 items-center justify-center rounded-xl shrink-0',
              KPI_TONES[tone]
            )}
          >
            <Icon className="h-5 w-5" />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

/* ============================================
   Alert row
   ============================================ */
function AlertRow({
  alert,
}: {
  alert: {
    userId: string;
    name: string;
    severity: 'high' | 'medium' | 'low';
    kind: string;
    message: string;
  };
}) {
  const toneClass =
    alert.severity === 'high'
      ? 'bg-destructive'
      : alert.severity === 'medium'
        ? 'bg-warning'
        : 'bg-muted-foreground/40';
  const Icon =
    alert.severity === 'high' ? AlertCircle : alert.severity === 'medium' ? AlertTriangle : Info;

  return (
    <Link
      href={`/team/${alert.userId}`}
      className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm transition-colors hover:bg-warning/5"
    >
      <div className={cn('h-1.5 w-1.5 shrink-0 rounded-full', toneClass)} />
      <Icon
        className={cn(
          'h-3.5 w-3.5 shrink-0',
          alert.severity === 'high'
            ? 'text-destructive'
            : alert.severity === 'medium'
              ? 'text-warning'
              : 'text-muted-foreground'
        )}
      />
      <span className="font-semibold text-foreground">{alert.name}</span>
      <span className="text-muted-foreground">{alert.message}</span>
    </Link>
  );
}

/* ============================================
   Leaderboard card
   ============================================ */
type LeaderboardMember = {
  userId: string;
  name: string;
  avatar: string | null;
  title: string | null;
  completedThisWeek: number;
  onTimePercent: number | null;
  avgCycleTimeDays: number | null;
  commentsThisWeek: number;
  notesAuthored: number;
};

function LeaderboardCard({
  title,
  subtitle,
  icon: Icon,
  iconColor,
  members,
  valueKey,
  valueLabel,
  lowerIsBetter,
}: {
  title: string;
  subtitle: string;
  icon: React.ComponentType<{ className?: string }>;
  iconColor: string;
  members: LeaderboardMember[];
  valueKey: 'completedThisWeek' | 'onTimePercent' | 'avgCycleTimeDays' | 'collab';
  valueLabel: string;
  lowerIsBetter?: boolean;
}) {
  const getValue = (m: LeaderboardMember) => {
    if (valueKey === 'collab') return m.commentsThisWeek + m.notesAuthored;
    return m[valueKey];
  };

  return (
    <Card className="border-border/60">
      <CardContent className="p-4">
        <div className="flex items-center gap-2 mb-3">
          <div className={cn('flex h-6 w-6 items-center justify-center rounded-md', iconColor)}>
            <Icon className="h-3.5 w-3.5" />
          </div>
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-foreground leading-tight">{title}</p>
            <p className="text-[10px] text-muted-foreground leading-tight">{subtitle}</p>
          </div>
        </div>
        {members.length === 0 ? (
          <p className="text-xs text-muted-foreground py-2">Not enough data yet</p>
        ) : (
          <div className="space-y-1.5">
            {members.map((m, i) => {
              const value = getValue(m);
              return (
                <Link
                  key={m.userId}
                  href={`/team/${m.userId}`}
                  className="flex items-center gap-2 rounded-md px-1 py-1 hover:bg-secondary/50 transition-colors"
                >
                  <div
                    className={cn(
                      'flex h-5 w-5 items-center justify-center rounded text-[10px] font-bold shrink-0',
                      i === 0 ? 'bg-warning/15 text-warning' : 'bg-secondary text-muted-foreground'
                    )}
                  >
                    {i === 0 ? <Crown className="h-3 w-3" /> : i + 1}
                  </div>
                  <Avatar className="h-5 w-5">
                    <AvatarImage src={m.avatar ?? undefined} />
                    <AvatarFallback className="text-[8px] bg-secondary">{m.name[0]}</AvatarFallback>
                  </Avatar>
                  <span className="flex-1 truncate text-xs text-foreground">
                    {m.name.split(' ')[0]}
                  </span>
                  <span className="text-xs font-semibold text-foreground tabular-nums">
                    {value ?? '—'}
                    {value !== null && value !== undefined && valueLabel}
                  </span>
                </Link>
              );
            })}
          </div>
        )}
        {lowerIsBetter && members.length > 0 && (
          <p className="mt-2 text-[11px] text-text-muted uppercase tracking-wider">
            lower is better
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/* ============================================
   Per-member card
   ============================================ */
function MemberStatsCard({
  stats,
}: {
  stats: {
    userId: string;
    name: string;
    avatar: string | null;
    title: string | null;
    openTasks: number;
    completedThisWeek: number;
    completedLastWeek: number;
    overdueTasks: number;
    avgCycleTimeDays: number | null;
    meetingsInvited: number;
    meetingsAttended: number;
    avgMinutesLate: number | null;
    onTimePercent: number | null;
    notesAuthored: number;
    projectsActive: number;
    commentsThisWeek: number;
    lastActiveAt: Date | null;
    tasksDoneSparkline: number[];
  };
}) {
  const { projects, meetings, collaboration, hasMetrics } = useMetricSources();
  const delta = stats.completedThisWeek - stats.completedLastWeek;
  const maxSpark = Math.max(1, ...stats.tasksDoneSparkline);

  // Health indicator: green if active, amber if idle, red if no tasks
  const health =
    stats.openTasks === 0
      ? { label: 'idle', bg: 'bg-destructive/10', dot: 'bg-destructive', text: 'text-destructive' }
      : stats.completedThisWeek === 0
        ? { label: 'stalled', bg: 'bg-warning/10', dot: 'bg-warning', text: 'text-warning' }
        : stats.completedThisWeek >= 5
          ? {
              label: 'on fire',
              bg: 'bg-warning/10',
              dot: 'bg-warning',
              text: 'text-warning',
            }
          : {
              label: 'active',
              bg: 'bg-success/10',
              dot: 'bg-success',
              text: 'text-success',
            };

  return (
    <Link href={`/team/${stats.userId}`} className="block h-full">
      <Card className="group h-full border-border/60 transition-all hover:border-border hover:shadow-lg hover:-translate-y-0.5">
        <CardContent className="flex h-full flex-col p-5">
          {/* Header */}
          <div className="flex items-center gap-3 mb-4">
            <Avatar className="h-10 w-10">
              <AvatarImage src={stats.avatar ?? undefined} />
              <AvatarFallback className="bg-secondary font-medium">
                {stats.name
                  .split(' ')
                  .map((n) => n[0])
                  .join('')
                  .slice(0, 2)}
              </AvatarFallback>
            </Avatar>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-foreground truncate group-hover:text-primary transition-colors">
                {stats.name}
              </p>
              <p className="text-[11px] text-muted-foreground truncate">{stats.title || ' '}</p>
            </div>
            {projects && (
              <div
                className={cn(
                  'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium',
                  health.bg,
                  health.text
                )}
              >
                {health.label === 'on fire' && <Flame className="h-2.5 w-2.5" />}
                {health.label === 'active' && <Sparkles className="h-2.5 w-2.5" />}
                <div className={cn('h-1 w-1 rounded-full', health.dot)} />
                {health.label}
              </div>
            )}
          </div>

          {/* 4-quadrant stats grid */}
          {projects && (
            <>
              {' '}
              <div className="grid grid-cols-2 gap-3">
                <Stat
                  label="Open"
                  value={stats.openTasks}
                  tone={stats.openTasks === 0 ? 'muted' : 'blue'}
                />
                <Stat
                  label="Done this week"
                  value={stats.completedThisWeek}
                  delta={delta}
                  tone={stats.completedThisWeek > 0 ? 'emerald' : 'muted'}
                />
                <Stat
                  label="Overdue"
                  value={stats.overdueTasks}
                  tone={stats.overdueTasks > 0 ? 'amber' : 'muted'}
                />
                <Stat
                  label="Cycle time"
                  value={stats.avgCycleTimeDays !== null ? `${stats.avgCycleTimeDays}d` : '—'}
                  tone="violet"
                />
              </div>
              {/* Sparkline */}
              <div className="mt-4 flex items-end gap-0.5 h-8">
                {stats.tasksDoneSparkline.map((count, i) => (
                  <div
                    key={i}
                    className={cn(
                      'flex-1 rounded-sm transition-all',
                      count === 0 ? 'bg-secondary' : 'bg-success/60'
                    )}
                    style={{ height: `${Math.max(8, (count / maxSpark) * 100)}%` }}
                    title={`${count} task${count === 1 ? '' : 's'} done`}
                  />
                ))}
              </div>
              <p className="mt-1 text-[11px] text-text-muted uppercase tracking-wider">
                7-day activity
              </p>
            </>
          )}

          {/* Meta row: meetings + collaboration + last active.
              Sits at a fixed offset; with the header/stats/sparkline all
              constant-height, this row aligns across every card. */}
          {hasMetrics && (
            <div className="mt-4 pt-3 border-t border-border/60 flex items-center justify-between text-[11px] text-muted-foreground">
              {meetings && (
                <div className="flex items-center gap-1.5" title="Meetings attended">
                  <Timer className="h-3 w-3" />
                  <span className="tabular-nums">
                    {stats.meetingsAttended}/{stats.meetingsInvited}
                  </span>
                  {stats.onTimePercent !== null && (
                    <span className="text-success">· {stats.onTimePercent}% on time</span>
                  )}
                </div>
              )}
              {collaboration && (
                <div className="flex items-center gap-1.5" title={collaboration}>
                  <MessageSquare className="h-3 w-3" />
                  <span className="tabular-nums">
                    {stats.notesAuthored + stats.commentsThisWeek}
                  </span>
                </div>
              )}
            </div>
          )}
          {stats.lastActiveAt && (
            <p className="mt-1 text-[10px] text-text-muted">
              Last active {formatDistanceToNow(new Date(stats.lastActiveAt), { addSuffix: true })}
            </p>
          )}
        </CardContent>
      </Card>
    </Link>
  );
}

function Stat({
  label,
  value,
  delta,
  tone,
}: {
  label: string;
  value: number | string;
  delta?: number;
  tone: 'emerald' | 'blue' | 'amber' | 'violet' | 'muted';
}) {
  return (
    <div className="rounded-lg bg-background/50 border border-border/40 px-2.5 py-2">
      <p className="text-[10px] font-medium uppercase tracking-wider text-text-muted">{label}</p>
      <p className={cn('mt-0.5 font-display text-xl font-bold tabular-nums', STAT_TONES[tone])}>
        {value}
      </p>
      {delta !== undefined && (
        <p
          className={cn(
            'text-[11px] font-medium tabular-nums',
            delta > 0 ? 'text-success' : 'text-warning'
          )}
        >
          {/* Reserve the line height even at 0 so cards stay aligned. */}
          {delta !== 0 ? `${delta > 0 ? '+' : ''}${delta} vs last week` : ' '}
        </p>
      )}
    </div>
  );
}

/* ============================================
   Skeleton
   ============================================ */
function StatsSkeleton() {
  return (
    <div className="space-y-6 animate-fade-in">
      <div>
        <Skeleton className="h-8 w-48 mb-2" />
        <Skeleton className="h-4 w-96" />
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Card key={i} className="border-border/60">
            <CardContent className="p-5">
              <Skeleton className="h-4 w-24 mb-3" />
              <Skeleton className="h-9 w-16" />
            </CardContent>
          </Card>
        ))}
      </div>
      <Card className="border-border/60">
        <CardContent className="p-6">
          <Skeleton className="h-44 w-full" />
        </CardContent>
      </Card>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 6 }).map((_, i) => (
          <Card key={i} className="border-border/60">
            <CardContent className="p-5">
              <Skeleton className="h-12 w-full mb-4" />
              <div className="grid grid-cols-2 gap-3">
                {Array.from({ length: 4 }).map((_, j) => (
                  <Skeleton key={j} className="h-14 w-full" />
                ))}
              </div>
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}
