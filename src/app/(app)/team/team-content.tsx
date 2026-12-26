'use client';

import { SelectField as StudioSelect } from '@/components/ui/select-field';
import { RoleAccessButton } from './role-access-panel';
import { memo, useEffect, useState, useMemo, useRef, type RefObject } from 'react';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import {
  Search,
  FolderKanban,
  CheckSquare,
  Users,
  Plus,
  X,
  Loader2,
  Check,
  Copy,
  CircleAlert,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogClose, DialogTitle } from '@/components/ui/dialog';
import { QueryError } from '@/components/ui/query-error';
import { Card, CardContent } from '@/components/ui/card';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { PageHeader } from '@/components/ui/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { useEntitlements } from '@/components/entitlements-provider';
import { isModuleGranted, moduleForProcedure } from '@/lib/module-catalog';
import { inviteCopyForVertical } from '@/lib/team/invite-copy';
import { trpc } from '@/lib/trpc';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/routers/_app';
import { enumLabel } from '@/lib/enum-label';
import { cn } from '@/lib/utils';
import { MemberAccessButton } from './member-access-panel';
import { ConvertedBranchAccessNotice } from './converted-branch-access-notice';
import { formatDistanceToNow } from 'date-fns';

type TeamMember = inferRouterOutputs<AppRouter>['team']['getAll'][number];
type OrganizationOverview = inferRouterOutputs<AppRouter>['organizationAdmin']['overview'];

const departmentColors: Record<string, string> = {
  LEADERSHIP: 'bg-muted text-foreground',
  // Keep the department tints with Studio text that meets AA in both themes.
  ENGINEERING: 'bg-blue-500/10 text-foreground',
  PRODUCT: 'bg-violet-500/10 text-foreground',
  QUALITY: 'bg-warning/10 text-foreground',
  MARKETING: 'bg-success/10 text-foreground',
  DESIGN: 'bg-pink-500/10 text-foreground',
};

const statusDot: Record<string, string> = {
  ACTIVE: 'bg-success',
  INACTIVE: 'bg-muted-foreground',
  ON_LEAVE: 'bg-warning',
  INVITED: 'bg-sky-500',
};

/** Statuses that occupy a licensed seat (mirrors the Organization seat count). */
const SEAT_STATUSES: ReadonlySet<string> = new Set(['ACTIVE', 'ON_LEAVE', 'INVITED']);

function memberCountLabel(count: number): string {
  return `${count} team ${count === 1 ? 'member' : 'members'}`;
}

export function TeamContent() {
  const { data: session } = useSession();
  const entitlements = useEntitlements();
  const canReadDirectory = isModuleGranted('hr', entitlements.enabledModules);
  // Require the resolved Administration grant before exposing member management;
  // isModuleGranted treats baseline modules as granted even when absent.
  const canManageMembers =
    session?.user?.role === 'ADMIN' &&
    entitlements.enabledModules.includes(moduleForProcedure('team.inviteMember')!);
  const eyebrow = entitlements.vertical === 'PHARMACY' ? 'Pharmacy' : 'FIRM';
  const [search, setSearch] = useState('');
  const [deptFilter, setDeptFilter] = useState('ALL');
  const [showAddMember, setShowAddMember] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const {
    data: team,
    isLoading,
    isError,
    refetch,
  } = trpc.team.getAll.useQuery(undefined, {
    enabled: canReadDirectory,
  });
  const people = trpc.organizationAdmin.overview.useQuery(undefined, {
    enabled: !canReadDirectory && canManageMembers,
    retry: false,
  });
  // Share the refreshed seat list with the heading; the layout entitlement
  // snapshot does not change when a successful invitation invalidates queries.
  const members = canManageMembers
    ? people.data?.organization.users.filter((user) => SEAT_STATUSES.has(user.status))
    : undefined;

  const departments = useMemo(() => {
    if (!team) return [];
    return [...new Set(team.map((m) => m.department))];
  }, [team]);

  const filtered = useMemo(() => {
    if (!team) return [];
    return team.filter((m) => {
      if (
        search &&
        !m.name.toLowerCase().includes(search.toLowerCase()) &&
        !m.title.toLowerCase().includes(search.toLowerCase())
      )
        return false;
      if (deptFilter !== 'ALL' && m.department !== deptFilter) return false;
      return true;
    });
  }, [team, search, deptFilter]);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={eyebrow}
        heading="Team"
        description={
          canReadDirectory
            ? !team
              ? isError
                ? 'Team directory unavailable.'
                : 'Loading team members…'
              : entitlements.vertical === 'PHARMACY'
                ? `${memberCountLabel(team.length)} in this pharmacy.`
                : `${memberCountLabel(team.length)} across ${departments.length} ${departments.length === 1 ? 'department' : 'departments'}.`
            : `${memberCountLabel(members?.length ?? entitlements.activeSeats)} in this workspace.`
        }
        actions={
          canManageMembers ? (
            <>
              {entitlements.vertical === 'PHARMACY' ? <RoleAccessButton /> : null}
              <Button ref={addButton} size="touch" onClick={() => setShowAddMember(true)}>
                <Plus className="h-4 w-4" />
                {canReadDirectory ? 'Add Member' : 'Invite a colleague'}
              </Button>
            </>
          ) : undefined
        }
      />

      {canManageMembers && entitlements.vertical === 'PHARMACY' ? (
        <ConvertedBranchAccessNotice />
      ) : null}

      {/* Toolbar */}
      {canReadDirectory ? (
        <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3">
          <div className="relative flex-1 w-full sm:max-w-xs">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <input
              type="text"
              aria-label="Search by name or role"
              placeholder="Search by name or role..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="flex h-10 w-full rounded-xl border border-border bg-card pl-9 pr-4 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              aria-pressed={deptFilter === 'ALL'}
              onClick={() => setDeptFilter('ALL')}
              className={cn(
                'rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                deptFilter === 'ALL'
                  ? 'bg-foreground text-background'
                  : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
              )}
            >
              All
            </button>
            {departments.map((d) => (
              <button
                key={d}
                aria-pressed={deptFilter === d}
                onClick={() => setDeptFilter(d)}
                className={cn(
                  'rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                  deptFilter === d
                    ? 'bg-foreground text-background'
                    : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
                )}
              >
                {enumLabel(d)}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {canReadDirectory && isError && (
        <QueryError subject="team members" onRetry={() => void refetch()} />
      )}
      {/* Team grid */}
      {!canReadDirectory ? (
        <StaffProfilesOffNotice
          canManageMembers={canManageMembers}
          people={people}
          members={members ?? []}
        />
      ) : isLoading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 8 }).map((_, i) => (
            <Card key={i} className="border-border/60">
              <CardContent className="p-6">
                <div className="flex items-center gap-4">
                  <Skeleton className="h-14 w-14 rounded-full" />
                  <div className="flex-1">
                    <Skeleton className="h-5 w-32 mb-2" />
                    <Skeleton className="h-3 w-24" />
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : !team || (isError && !filtered.length) ? null : filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border py-20">
          <Users className="h-12 w-12 text-muted-foreground/20" />
          <h2 className="mt-4 font-display text-lg font-semibold text-foreground">
            No team members found
          </h2>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {filtered.map((member) => (
            <TeamMemberCard key={member.id} member={member} />
          ))}
        </div>
      )}

      {canManageMembers && showAddMember && (
        <AddMemberModal returnFocus={addButton} onClose={() => setShowAddMember(false)} />
      )}
    </div>
  );
}

/**
 * Shown when the workspace's plan does not include staff profiles (the HR
 * module). Explains it in plain words and points to the next step instead of
 * an empty directory. Administrators also see who occupies the workspace's
 * seats, read from the Organization people list they already manage.
 */
function StaffProfilesOffNotice({
  canManageMembers,
  people,
  members,
}: {
  canManageMembers: boolean;
  people: { data?: OrganizationOverview; isLoading: boolean; isError: boolean };
  members: OrganizationOverview['organization']['users'];
}) {
  const { vertical } = useEntitlements();
  const copy = inviteCopyForVertical(vertical);
  const isPharmacy = vertical === 'PHARMACY';
  // The role template (e.g. Cashier, Pharmacist) controls counter and
  // dispensing access, so it is shown beside the base role whenever assigned.
  const roleNames = new Map(
    (people.data?.organization.roles ?? []).map((role) => [role.id, role.name])
  );

  return (
    <SectionCard title={isPharmacy ? 'Pharmacy staff' : 'Staff profiles are not part of your plan'}>
      <div className="space-y-3 text-sm text-text-muted">
        <p>
          {isPharmacy
            ? 'Pharmacy staff are invited here and receive an email to set their own password. Choose the pharmacy role that controls their access.'
            : 'Staff profiles add departments, skills, contact details and time off for each person. Your plan does not include them yet, so this page shows how many people are in the workspace but not their profiles.'}
        </p>
        {canManageMembers ? (
          <p>
            Use Invite a colleague to send someone a sign-in link. To change a person&apos;s access,
            open{' '}
            <Link
              href="/organization"
              className="font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Organization
            </Link>{' '}
            and use People and access.
            {!isPharmacy &&
              ' To turn on staff profiles, ask your platform operator to add the HR module to your plan.'}
          </p>
        ) : (
          <p>
            If you need someone added or a profile changed, ask the workspace owner or an
            administrator.
          </p>
        )}
      </div>
      {canManageMembers ? (
        people.isLoading ? (
          <div className="mt-4 space-y-2" aria-label="Loading members">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : people.isError ? (
          <p className="mt-4 text-sm text-text-muted" role="alert">
            The member list could not be loaded. It is still available on the Organization page.
          </p>
        ) : members.length ? (
          <ul
            className="mt-4 divide-y divide-border/60 border-t border-border/60"
            aria-label="Workspace members"
          >
            {members.map((user) => {
              const template = user.organizationRoleId
                ? roleNames.get(user.organizationRoleId)
                : undefined;
              return (
                <li
                  key={user.id}
                  className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-foreground">{user.name}</p>
                    <p className="truncate text-xs text-foreground">
                      {copy.baseRoleLabels[user.role]}
                      {template ? ` · ${template}` : null}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">{user.title}</p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">
                    <StatusPill status={user.status} label={statusLabel(user.status)} />
                    {isPharmacy ? <MemberAccessButton userId={user.id} name={user.name} /> : null}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null
      ) : null}
    </SectionCard>
  );
}

function statusLabel(status: string): string {
  return status === 'ON_LEAVE' ? 'On leave' : status.charAt(0) + status.slice(1).toLowerCase();
}

const TeamMemberCard = memo(function TeamMemberCard({ member }: { member: TeamMember }) {
  const utils = trpc.useUtils();
  const projects = useEntitlements().enabledModules.includes('projects');
  const prefetch = () => utils.team.getById.prefetch({ id: member.id });

  return (
    <Link href={`/team/${member.id}`} onMouseEnter={prefetch} onFocus={prefetch}>
      <Card className="group h-full border-border/60 transition-all duration-200 hover:border-border hover:shadow-lg hover:-translate-y-0.5 cursor-pointer">
        <CardContent className="p-6">
          <div className="flex items-start gap-4">
            <div className="relative">
              <Avatar className="h-14 w-14">
                <AvatarImage src={member.avatar ?? undefined} />
                <AvatarFallback className="bg-secondary text-foreground font-semibold text-lg">
                  {member.name
                    .split(' ')
                    .map((n) => n[0])
                    .join('')}
                </AvatarFallback>
              </Avatar>
              <div
                className={cn(
                  'absolute -bottom-0.5 -right-0.5 h-3.5 w-3.5 rounded-full border-2 border-card',
                  statusDot[member.status]
                )}
              />
            </div>
            <div className="flex-1 min-w-0">
              <h2 className="text-sm font-semibold text-foreground truncate group-hover:text-primary transition-colors">
                {member.name}
              </h2>
              <p className="text-xs text-muted-foreground mt-0.5 truncate">{member.title}</p>
              <div className="flex items-center gap-2 mt-2">
                <span
                  className={cn(
                    'rounded-md px-2 py-0.5 text-[10px] font-medium',
                    departmentColors[member.department]
                  )}
                >
                  {enumLabel(member.department)}
                </span>
                {member.role === 'ADMIN' && (
                  <span className="rounded-md bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                    Admin
                  </span>
                )}
                {member.role === 'HR' && (
                  <span className="rounded-md bg-indigo-500/10 px-2 py-0.5 text-[10px] font-medium text-foreground">
                    HR
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between mt-4 pt-3 border-t border-border/60 text-xs text-muted-foreground">
            {projects && (
              <div className="flex items-center gap-3">
                <span className="flex items-center gap-1">
                  <FolderKanban className="h-3 w-3" />
                  {member._count.projectMembers}
                </span>
                <span className="flex items-center gap-1">
                  <CheckSquare className="h-3 w-3" />
                  {member._count.assignedTasks}
                </span>
              </div>
            )}
            {member.lastActiveAt && (
              <span>{formatDistanceToNow(new Date(member.lastActiveAt), { addSuffix: true })}</span>
            )}
          </div>
        </CardContent>
      </Card>
    </Link>
  );
});

export function AddMemberModal({
  returnFocus,
  onClose,
  onInvited,
}: {
  returnFocus?: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  /** Lets a host surface (e.g. Organization) refresh its own member list. */
  onInvited?: () => void;
}) {
  const firstField = useRef<HTMLInputElement>(null);
  const vertical = useEntitlements().vertical;
  const copy = inviteCopyForVertical(vertical);
  const utils = trpc.useUtils();
  const inviteMember = trpc.team.inviteMember.useMutation();
  const departmentQuery = trpc.organizationAdmin.departments.useQuery(undefined, { retry: false });
  const roleQuery = trpc.organizationAdmin.roles.useQuery(undefined, { retry: false });
  const departmentOptions = (departmentQuery.data ?? []).filter((item) => item.active);
  // SEC-I (DEV-827): never offer a role the invite cannot grant exactly.
  const hiddenRoleKeys = copy.inviteHiddenRoleTemplateKeys ?? [];
  const roleOptions = (roleQuery.data ?? []).filter((item) => !hiddenRoleKeys.includes(item.key));

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'ADMIN' | 'HR' | 'EMPLOYEE'>('EMPLOYEE');
  const [organizationRoleId, setOrganizationRoleId] = useState('');
  const [department, setDepartment] = useState('');
  const [title, setTitle] = useState('');
  const [phone, setPhone] = useState('');
  const [bio, setBio] = useState('');
  const [skillInput, setSkillInput] = useState('');
  const [skills, setSkills] = useState<string[]>([]);
  // DEV-959B: in a pharmacy, inviting someone into a role with a weighty sub-role needs the
  // owner's own PIN, checked on the server by the shared verifier.
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [sent, setSent] = useState<{
    email: string;
    inviteUrl: string;
    emailDelivery: 'SENT' | 'FAILED';
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const feedback = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error || sent) feedback.current?.focus();
  }, [error, sent]);

  const selectedDepartment = departmentOptions.find((item) => item.key === department);
  // DEV-673: a vertical with role-template base roles shows one role picker, and the
  // chosen template also sets the base role sent to the server.
  const templateBaseRoles = copy.roleTemplateBaseRoles;
  const selectedRoleTemplate = roleOptions.find((item) => item.id === organizationRoleId);
  const submittedRole =
    templateBaseRoles === undefined
      ? role
      : selectedRoleTemplate &&
          Object.prototype.hasOwnProperty.call(templateBaseRoles, selectedRoleTemplate.key)
        ? templateBaseRoles[selectedRoleTemplate.key]
        : 'EMPLOYEE';
  const selectedRoleDescription =
    selectedRoleTemplate &&
    copy.roleTemplateDescriptions &&
    Object.prototype.hasOwnProperty.call(copy.roleTemplateDescriptions, selectedRoleTemplate.key)
      ? copy.roleTemplateDescriptions[selectedRoleTemplate.key]
      : undefined;
  const departmentReady =
    !departmentQuery.isFetching && !departmentQuery.isError && Boolean(selectedDepartment);

  const handleSubmit = () => {
    setError('');
    if (
      !name.trim() ||
      !email.trim() ||
      !title.trim() ||
      !departmentReady ||
      inviteMember.isPending
    )
      return;
    const submittedEmail = email.trim().toLowerCase();
    inviteMember.mutate(
      {
        name: name.trim(),
        email: submittedEmail,
        role: submittedRole,
        organizationRoleId: organizationRoleId || null,
        department,
        title: title.trim(),
        phone: phone || undefined,
        bio: bio || undefined,
        skills,
        ...(vertical === 'PHARMACY' && pin ? { pin } : {}),
      },
      {
        onSuccess: (data) => {
          utils.team.getAll.invalidate();
          // Without the HR module the Team page lists members from the
          // Organization overview, which Organization's People list shares.
          utils.organizationAdmin.overview.invalidate();
          onInvited?.();
          setCopied(false);
          setSent({
            email: submittedEmail,
            inviteUrl: data.inviteUrl,
            emailDelivery: data.emailDelivery,
          });
        },
        onError: (err) => setError(err.message),
      }
    );
  };

  const handleCopy = async () => {
    if (!sent) return;
    try {
      await navigator.clipboard.writeText(sent.inviteUrl);
      setCopied(true);
      setError('');
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Could not copy the link. Select and copy the invite link below.');
    }
  };

  return (
    <Dialog
      defaultOpen
      onOpenChangeComplete={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        initialFocus={firstField}
        finalFocus={returnFocus}
        showCloseButton={false}
        className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] gap-0 overflow-y-auto p-0 sm:max-w-lg"
      >
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-border/60 bg-popover px-6 py-4">
          <DialogTitle>Add Team Member</DialogTitle>
          <DialogClose render={<Button variant="ghost" size="icon" aria-label="Close" />}>
            <X aria-hidden />
          </DialogClose>
        </div>

        {sent ? (
          <div className="p-6">
            <div className="flex flex-col items-center py-6 text-center">
              <div
                className={cn(
                  'flex h-14 w-14 items-center justify-center rounded-full',
                  sent.emailDelivery === 'SENT'
                    ? 'bg-success/10 text-success'
                    : 'bg-destructive/10 text-destructive'
                )}
              >
                {sent.emailDelivery === 'SENT' ? (
                  <Check className="h-7 w-7" />
                ) : (
                  <CircleAlert className="h-7 w-7" />
                )}
              </div>
              <div
                ref={error ? undefined : feedback}
                tabIndex={-1}
                className="scroll-mt-20 wrap-anywhere"
                role={sent.emailDelivery === 'FAILED' ? 'alert' : 'status'}
              >
                <h3 className="mt-4 font-display text-lg font-semibold text-foreground">
                  {sent.emailDelivery === 'SENT'
                    ? `Invitation sent to ${sent.email}`
                    : `Invite email failed for ${sent.email}`}
                </h3>
                <p className="mt-1.5 text-sm text-muted-foreground">
                  {sent.emailDelivery === 'SENT'
                    ? 'They’ll receive an email to set their password and finish their profile.'
                    : 'The invitation was created, but the email could not be sent. Copy the link to share it directly, or retry sending.'}
                </p>
              </div>
              {error && (
                <div
                  ref={feedback}
                  tabIndex={-1}
                  role="alert"
                  className="mt-3 scroll-mt-20 wrap-anywhere text-sm text-destructive"
                >
                  {error}
                </div>
              )}
              <div className="mt-6 w-full rounded-xl border border-border bg-card px-4 py-3 text-left">
                <p className="mb-1.5 text-xs font-medium text-muted-foreground">Invite link</p>
                <p className="break-all text-sm text-foreground">{sent.inviteUrl}</p>
              </div>
              <div className="mt-4 flex w-full flex-wrap items-center gap-2">
                <Button variant="outline" size="touch" onClick={handleCopy}>
                  {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                  {copied ? 'Copied!' : 'Copy invite link'}
                </Button>
                {sent.emailDelivery === 'FAILED' && (
                  <Button
                    variant="outline"
                    size="touch"
                    onClick={handleSubmit}
                    disabled={inviteMember.isPending || !departmentReady}
                  >
                    {inviteMember.isPending ? 'Sending…' : 'Resend invite'}
                  </Button>
                )}
                <DialogClose render={<Button size="touch" />}>Done</DialogClose>
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="p-6 space-y-5">
              {error && (
                <div
                  ref={feedback}
                  tabIndex={-1}
                  role="alert"
                  className="scroll-mt-20 wrap-anywhere rounded-xl border border-destructive/20 bg-destructive/10 px-4 py-3 text-sm text-destructive"
                >
                  {error}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="invite-name"
                    className="block text-sm font-medium text-foreground mb-1.5"
                  >
                    Full Name *
                  </label>
                  <input
                    ref={firstField}
                    id="invite-name"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={copy.namePlaceholder}
                    className="w-full rounded-xl border border-border bg-card px-4 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                  />
                </div>
                <div>
                  <label
                    htmlFor="invite-email"
                    className="block text-sm font-medium text-foreground mb-1.5"
                  >
                    Email *
                  </label>
                  <input
                    type="email"
                    id="invite-email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder={copy.emailPlaceholder}
                    className="w-full rounded-xl border border-border bg-card px-4 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="invite-title"
                    className="block text-sm font-medium text-foreground mb-1.5"
                  >
                    Job Title *
                  </label>
                  <input
                    id="invite-title"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder={copy.titlePlaceholder}
                    className="w-full rounded-xl border border-border bg-card px-4 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                  />
                </div>
                <div>
                  <label
                    htmlFor="invite-phone"
                    className="block text-sm font-medium text-foreground mb-1.5"
                  >
                    Phone
                  </label>
                  <input
                    id="invite-phone"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder={copy.phonePlaceholder}
                    className="w-full rounded-xl border border-border bg-card px-4 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="invite-department"
                    className="block text-sm font-medium text-foreground mb-1.5"
                  >
                    Department
                  </label>
                  <StudioSelect
                    id="invite-department"
                    value={selectedDepartment ? department : ''}
                    disabled={
                      departmentQuery.isFetching ||
                      departmentQuery.isError ||
                      !departmentOptions.length ||
                      inviteMember.isPending
                    }
                    aria-describedby="invite-department-status"
                    aria-invalid={Boolean(department && !selectedDepartment)}
                    onChange={(e) => setDepartment(e.target.value)}
                    className="w-full rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                  >
                    <option value="">Choose a department</option>
                    {departmentOptions.map((item) => (
                      <option key={item.key} value={item.key}>
                        {item.name}
                      </option>
                    ))}
                  </StudioSelect>
                  <div
                    id="invite-department-status"
                    className="mt-2 text-sm text-text-muted"
                    role={departmentQuery.isError ? 'alert' : 'status'}
                  >
                    {departmentQuery.isFetching
                      ? 'Loading departments…'
                      : departmentQuery.isError
                        ? 'Departments could not be loaded. Retry or ask your administrator to check access.'
                        : !departmentOptions.length
                          ? 'No active departments are available. Ask your administrator to review the organization department catalog.'
                          : department && !selectedDepartment
                            ? 'That department is no longer available. Choose an active department.'
                            : 'Choose from this workspace’s active departments.'}
                    {departmentQuery.isError ? (
                      <Button
                        type="button"
                        variant="outline"
                        className="mt-2"
                        onClick={() => void departmentQuery.refetch()}
                      >
                        Retry departments
                      </Button>
                    ) : null}
                  </div>
                </div>
                {templateBaseRoles === undefined && (
                  <div>
                    <div
                      id="invite-role-label"
                      className="block text-sm font-medium text-foreground mb-1.5"
                    >
                      Role
                    </div>
                    <div
                      role="group"
                      aria-labelledby="invite-role-label"
                      className="flex rounded-xl border border-border overflow-hidden"
                    >
                      {(['EMPLOYEE', 'HR', 'ADMIN'] as const).map((r) => (
                        <button
                          key={r}
                          aria-pressed={role === r}
                          onClick={() => setRole(r)}
                          className={cn(
                            'flex-1 py-2.5 text-xs font-medium transition-colors',
                            role === r
                              ? 'bg-foreground text-background'
                              : 'bg-card text-muted-foreground hover:text-foreground'
                          )}
                        >
                          {copy.baseRoleLabels[r]}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div>
                <label
                  htmlFor="invite-role-template"
                  className="block text-sm font-medium text-foreground mb-1.5"
                >
                  {templateBaseRoles === undefined ? copy.staffRoleLabel : 'Role'}
                </label>
                <StudioSelect
                  id="invite-role-template"
                  aria-describedby="invite-role-template-help"
                  value={organizationRoleId}
                  disabled={roleQuery.isFetching || roleQuery.isError || inviteMember.isPending}
                  onChange={(event) => setOrganizationRoleId(event.target.value)}
                  className="w-full rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                >
                  <option value="">{copy.noRoleOption}</option>
                  {roleOptions.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </StudioSelect>
                <p id="invite-role-template-help" className="mt-2 text-sm text-text-muted">
                  {roleQuery.isFetching
                    ? 'Loading staff roles…'
                    : roleQuery.isError
                      ? 'Staff roles could not be loaded.'
                      : (selectedRoleDescription ?? copy.staffRoleHelp)}
                  {templateBaseRoles !== undefined &&
                    ` Access level: ${copy.baseRoleLabels[submittedRole]}.`}
                </p>
              </div>

              {vertical === 'PHARMACY' ? (
                <div>
                  <label
                    htmlFor="invite-access-pin"
                    className="block text-sm font-medium text-foreground mb-1.5"
                  >
                    Your PIN
                  </label>
                  <input
                    id="invite-access-pin"
                    type="password"
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={8}
                    value={pin}
                    onChange={(event) => setPin(event.target.value)}
                    aria-describedby="invite-access-pin-help"
                    className="w-40 rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                  />
                  <p id="invite-access-pin-help" className="mt-2 text-sm text-text-muted">
                    Needed when the role gives a sub-role that carries extra weight. Only the owner
                    can give one.
                  </p>
                </div>
              ) : null}

              <div>
                <label
                  htmlFor="invite-bio"
                  className="block text-sm font-medium text-foreground mb-1.5"
                >
                  Bio
                </label>
                <textarea
                  id="invite-bio"
                  value={bio}
                  onChange={(e) => setBio(e.target.value)}
                  rows={2}
                  placeholder="Brief bio..."
                  className="w-full rounded-xl border border-border bg-card px-4 py-2.5 text-sm text-foreground placeholder:text-muted-foreground resize-none focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </div>

              <div>
                <label
                  htmlFor="invite-skillInput"
                  className="block text-sm font-medium text-foreground mb-1.5"
                >
                  Skills
                </label>
                <div className="flex gap-2">
                  <input
                    id="invite-skillInput"
                    value={skillInput}
                    onChange={(e) => setSkillInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const v = skillInput.trim();
                        if (v && !skills.includes(v)) {
                          setSkills([...skills, v]);
                          setSkillInput('');
                        }
                      }
                    }}
                    placeholder="Add skill, press Enter..."
                    className="min-w-0 flex-1 rounded-xl border border-border bg-card px-4 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                  />
                </div>
                {skills.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {skills.map((s) => (
                      <span
                        key={s}
                        className="inline-flex items-center gap-1 rounded-lg bg-secondary px-2.5 py-1 text-xs font-medium text-foreground"
                      >
                        {s}
                        <button
                          aria-label={`Remove ${s}`}
                          onClick={() => setSkills(skills.filter((sk) => sk !== s))}
                          className="text-muted-foreground hover:text-foreground"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="sticky bottom-0 flex items-center justify-end gap-2 border-t border-border/60 bg-background px-6 py-4">
              <DialogClose render={<Button size="touch" variant="outline" />}>Cancel</DialogClose>
              <button
                onClick={handleSubmit}
                disabled={
                  !name.trim() ||
                  !email.trim() ||
                  !title.trim() ||
                  !departmentReady ||
                  inviteMember.isPending
                }
                className="flex items-center gap-2 rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground transition-all hover:bg-primary-hover active:scale-[0.98] disabled:opacity-40 disabled:pointer-events-none"
              >
                {inviteMember.isPending ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Sending…
                  </>
                ) : (
                  'Send Invite'
                )}
              </button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
