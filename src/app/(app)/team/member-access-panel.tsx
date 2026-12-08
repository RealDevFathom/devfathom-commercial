'use client';

import {
  useApprovalSecretKind,
  useOwnApprovalLabel,
} from '@/components/pharmacy/own-approval-copy';

import { useId, useRef, useState, type FormEvent } from 'react';
import { ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Eyebrow } from '@/components/ui/eyebrow';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select-field';
import { Skeleton } from '@/components/ui/skeleton';
import { SIGNIN_ALLOWED_STATUSES } from '@/lib/auth/constants';
import { ALL_BRANCHES_SUB_ROLE_KEY } from '@/lib/abac/pharmacy-sub-role-weight';
import { trpc } from '@/lib/trpc';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/routers/_app';

type MemberAccess = inferRouterOutputs<AppRouter>['organizationAdmin']['memberAccess'];
type SubRole = MemberAccess['groups'][number]['subRoles'][number];
type Ticking = MemberAccess['ticking'];

/** What an administrator can do beyond the ticks, by how they are an administrator. */
export const MEMBER_ACCESS_ADMIN_NOTES = {
  full: 'As a workspace administrator, this person can also do things the ticks do not show: act at every branch, close and reopen the day, reset staff PINs and change workspace settings. Where the Pharmacy Finance module is on and they keep finance access, they can also record and pay supplier invoices; reversing one also needs Manage their branches and their own PIN.',
  'access-only':
    'This person has administrator access, so they can also use the workspace settings and the other administrator screens, which the ticks do not show.',
  'role-only':
    'This person is a workspace administrator, so some pharmacy checks let them act at every branch, close and reopen the day, and reset staff PINs, which the ticks do not show.',
} as const;

/** Shown when the screen has no editing information for this person. */
export const MEMBER_ACCESS_READ_ONLY_NOTE = 'You cannot change these ticks.';

/** DEV-959B: how ticking works, shown to someone who may change them. */
export const MEMBER_ACCESS_EDIT_NOTE =
  'Tick or untick to change what this person can do. A change applies from their next action, and every change is recorded with your name.';

/** Why one box cannot be changed by an administrator who is not the owner. */
export const MEMBER_ACCESS_NOT_HELD_NOTE = 'You cannot change this: you cannot do it yourself.';
export const MEMBER_ACCESS_OWNER_ONLY_NOTE =
  'Only the owner can change this: it carries extra weight.';

/** OW1: an owner already works at every branch, so the box is shown ticked and fixed. */
export const MEMBER_ACCESS_OWNER_ALL_BRANCHES_NOTE =
  'Owners already work at every branch. This cannot be changed.';

/** The outcome of a change: why it was refused, or a note about what else it changed. */
export type MemberAccessOutcome = { error: string | null; note: string | null };

/** What the panel calls to change ticks; the server decides and re-checks every rule. */
export type MemberAccessEditor = {
  pending: boolean;
  setSubRole: (input: {
    subRoleKey: string;
    ticked: boolean;
    pin?: string;
  }) => Promise<MemberAccessOutcome>;
  applyRole: (input: { roleKey: string; pin?: string }) => Promise<MemberAccessOutcome>;
};

type Notice = { text: string; error: boolean } | null;

function noticeOf(outcome: MemberAccessOutcome): Notice {
  if (outcome.error) return { text: outcome.error, error: true };
  return outcome.note ? { text: outcome.note, error: false } : null;
}

/**
 * Why this viewer may not change one box, or null when they may. The owner may change every
 * box; an administrator who is not the owner only the non-weighty sub-roles they hold.
 */
function lockedNote(ticking: Ticking | undefined, subRole: SubRole): string | null {
  if (!ticking?.editing.allowed) return MEMBER_ACCESS_READ_ONLY_NOTE;
  if (ticking.targetIsOwner && subRole.key === ALL_BRANCHES_SUB_ROLE_KEY)
    return MEMBER_ACCESS_OWNER_ALL_BRANCHES_NOTE;
  if (ticking.viewerIsOwner) return null;
  if (ticking.weighty[subRole.key]) return MEMBER_ACCESS_OWNER_ONLY_NOTE;
  return ticking.viewerHolds.includes(subRole.key) ? null : MEMBER_ACCESS_NOT_HELD_NOTE;
}

function roleSummary(member: MemberAccess['member']): string {
  const role = member.roleName
    ? `${member.roleName}${member.customRole ? ' (custom role)' : ''}`
    : 'No pharmacy role';
  if (member.exceptionCount === 0) return role;
  const exceptions = `${member.exceptionCount} personal ${
    member.exceptionCount === 1 ? 'exception' : 'exceptions'
  }`;
  return `${role}, plus ${exceptions}`;
}

/** The one-line warning and the owner's PIN, before a weighty sub-role is given or taken away. */
function PinConfirm({
  subRole,
  giving,
  line,
  pending,
  onConfirm,
  onCancel,
}: {
  subRole: SubRole;
  giving: boolean;
  line: string;
  pending: boolean;
  onConfirm: (pin: string) => Promise<MemberAccessOutcome>;
  onCancel: () => void;
}) {
  const needsCode = useApprovalSecretKind() === 'CODE';
  const id = useId();
  const [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const pin = String(new FormData(event.currentTarget).get('pin') ?? '');
    setError((await onConfirm(pin)).error);
  }
  return (
    <form
      onSubmit={submit}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-line`}
      className="mt-2 space-y-2 rounded-xs border border-border-subtle bg-surface-sunken p-3"
    >
      <p id={`${id}-title`} className="text-sm font-medium text-foreground">
        {giving ? 'Give' : 'Take away'} {subRole.label}?
      </p>
      <p id={`${id}-line`} className="text-sm text-text-muted">
        {line}
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1.5 text-sm">
          {needsCode ? 'Your approval code' : 'Your PIN'}
          <Input
            name="pin"
            type="password"
            inputMode="numeric"
            autoComplete={needsCode ? 'one-time-code' : 'off'}
            required
            maxLength={needsCode ? 6 : 8}
            autoFocus
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-error` : undefined}
            className="min-h-11 w-40"
          />
        </label>
        <Button type="submit" className="min-h-11" disabled={pending}>
          {pending ? 'Saving…' : giving ? 'Give it' : 'Take it away'}
        </Button>
        <Button type="button" variant="outline" className="min-h-11" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  );
}

function SubRoleRow({
  subRole,
  locked,
  weightyLine,
  roleNote,
  personal,
  editor,
  onChanged,
}: {
  subRole: SubRole;
  locked: string | null;
  weightyLine?: string;
  roleNote?: string;
  personal?: 'ALLOW' | 'DENY';
  editor?: Pick<MemberAccessEditor, 'pending' | 'setSubRole'>;
  onChanged: (notice: Notice) => void;
}) {
  const id = useId();
  const [confirming, setConfirming] = useState<{ giving: boolean } | null>(null);
  const stateLabel =
    subRole.state === 'on' ? 'Allowed' : subRole.state === 'partial' ? 'Partly allowed' : '';
  const editable = Boolean(editor) && locked === null;

  function toggle(checked: boolean) {
    if (!editor || !editable || editor.pending) return;
    if (weightyLine) {
      setConfirming({ giving: checked });
      return;
    }
    void editor
      .setSubRole({ subRoleKey: subRole.key, ticked: checked })
      .then((outcome) => onChanged(noticeOf(outcome)));
  }

  return (
    <li className="flex items-start gap-3 py-2.5">
      <Checkbox
        className="mt-0.5"
        checked={subRole.state === 'on'}
        indeterminate={subRole.state === 'partial'}
        disabled={!editable || editor?.pending}
        onCheckedChange={(checked) => toggle(checked)}
        aria-labelledby={`${id}-label`}
        aria-describedby={[
          roleNote && `${id}-role-note`,
          editor && locked && `${id}-locked`,
          `${id}-description`,
        ]
          .filter(Boolean)
          .join(' ')}
      />
      <div className="min-w-0 flex-1 space-y-0.5">
        <p id={`${id}-label`} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          <span className="font-medium text-foreground">{subRole.label}</span>
          {stateLabel ? <span className="sr-only">{stateLabel}</span> : null}
          {subRole.sensitive ? (
            <span className="eyebrow inline-flex items-center gap-1 text-warning">
              <ShieldAlert className="size-3" aria-hidden />
              Extra care
            </span>
          ) : null}
          {personal ? (
            <span className="eyebrow text-text-muted">
              {personal === 'ALLOW' ? 'Added for this person' : 'Removed for this person'}
            </span>
          ) : null}
        </p>
        {roleNote && (
          <p id={`${id}-role-note`} className="text-xs text-text-muted">
            {roleNote}
          </p>
        )}
        {editor && locked ? (
          <p id={`${id}-locked`} className="text-xs text-text-muted">
            {locked}
          </p>
        ) : null}
        <ul
          id={`${id}-description`}
          className="list-disc space-y-0.5 pl-4 text-xs leading-relaxed text-text-muted"
        >
          {subRole.allows.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        {confirming && editor && weightyLine ? (
          <PinConfirm
            subRole={subRole}
            giving={confirming.giving}
            line={weightyLine}
            pending={editor.pending}
            onCancel={() => setConfirming(null)}
            onConfirm={async (pin) => {
              const outcome = await editor.setSubRole({
                subRoleKey: subRole.key,
                ticked: confirming.giving,
                pin,
              });
              if (!outcome.error) {
                setConfirming(null);
                onChanged(noticeOf(outcome));
              }
              return outcome;
            }}
          />
        ) : null}
      </div>
    </li>
  );
}

/** Choosing a ready-made role ticks exactly its sub-roles (and clears personal ticks). */
function StartingRole({
  ticking,
  groups,
  editor,
  onChanged,
}: {
  ticking: Ticking;
  groups: MemberAccess['groups'];
  editor: MemberAccessEditor;
  onChanged: (notice: Notice) => void;
}) {
  const approvalLabel = useOwnApprovalLabel();
  const id = useId();
  const [roleKey, setRoleKey] = useState(ticking.roleKey ?? '');
  const chosen = ticking.startingRoles.find((role) => role.key === roleKey);
  const weighty = chosen?.weighty ?? [];
  const labels = new Map(
    groups.flatMap((group) => group.subRoles.map((subRole) => [subRole.key, subRole.label]))
  );
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!roleKey) return;
    const form = event.currentTarget;
    const pin = String(new FormData(form).get('pin') ?? '');
    const outcome = await editor.applyRole({ roleKey, ...(pin ? { pin } : {}) });
    if (!outcome.error) form.reset();
    onChanged(noticeOf(outcome));
  }
  return (
    <form
      onSubmit={submit}
      aria-label="Start from a ready-made role"
      className="flex flex-wrap items-end gap-2"
    >
      <label htmlFor={`${id}-role`} className="grid gap-1.5 text-sm">
        Start from a ready-made role
        <SelectField
          id={`${id}-role`}
          value={roleKey}
          onChange={(event) => setRoleKey(event.target.value)}
          aria-describedby={`${id}-help`}
          className="min-h-11 rounded-control border border-input bg-transparent px-2.5 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
        >
          <option value="">Choose a role</option>
          {ticking.startingRoles.map((role) => (
            <option key={role.key} value={role.key}>
              {role.name}
            </option>
          ))}
        </SelectField>
      </label>
      <label className="grid gap-1.5 text-sm">
        {approvalLabel}
        <Input
          name="pin"
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={8}
          required={weighty.length > 0}
          aria-describedby={`${id}-help${weighty.length ? ` ${id}-weighty` : ''}`}
          className="min-h-11 w-40"
        />
      </label>
      <Button
        type="submit"
        variant="outline"
        className="min-h-11"
        disabled={!roleKey || editor.pending}
      >
        {editor.pending ? 'Saving…' : 'Use this role'}
      </Button>
      <p id={`${id}-help`} className="w-full text-sm text-text-muted">
        Ticks exactly that role&apos;s sub-roles and clears this person&apos;s own ticks.{' '}
        {approvalLabel} is needed when the role gives a sub-role that carries extra weight.
      </p>
      {chosen && weighty.length ? (
        <div
          id={`${id}-weighty`}
          className="w-full space-y-1.5 rounded-xs border border-border-subtle bg-surface-sunken p-3"
        >
          <p className="text-sm font-medium text-foreground">
            {chosen.name} gives these sub-roles that carry extra weight:
          </p>
          <ul className="list-disc space-y-1 pl-4 text-sm text-text-muted">
            {weighty.map((key) => (
              <li key={key}>
                <span className="font-medium text-foreground">{labels.get(key) ?? key}</span>:{' '}
                <span>{ticking.weighty[key]}</span>
              </li>
            ))}
          </ul>
          {ticking.viewerIsOwner ? null : (
            <p className="text-sm text-text-muted">{MEMBER_ACCESS_OWNER_ONLY_NOTE}</p>
          )}
        </div>
      ) : null}
    </form>
  );
}

/** "What this person can do": every sub-role, grouped by role, theirs ticked (DEV-959B: editable). */
export function MemberAccessPanel({ userId }: { userId: string }) {
  const access = trpc.organizationAdmin.memberAccess.useQuery({ userId }, { retry: false });
  const utils = trpc.useUtils();
  const setSubRole = trpc.organizationAdmin.setMemberSubRole.useMutation();
  const applyRole = trpc.organizationAdmin.applyMemberRoleTemplate.useMutation();
  const groups = access.data?.groups ?? [];

  async function run(
    change: () => Promise<{ changed: string[] }>,
    wanted?: string
  ): Promise<MemberAccessOutcome> {
    try {
      const result = await change();
      await utils.organizationAdmin.memberAccess.invalidate({ userId });
      const others = result.changed.filter((key) => key !== wanted);
      return { error: null, note: wanted && others.length ? alsoChanged(groups, others) : null };
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : 'The change could not be saved.',
        note: null,
      };
    }
  }

  const editor: MemberAccessEditor = {
    pending: setSubRole.isPending || applyRole.isPending,
    setSubRole: (input) =>
      run(() => setSubRole.mutateAsync({ userId, ...input }), input.subRoleKey),
    applyRole: (input) => run(() => applyRole.mutateAsync({ userId, ...input })),
  };
  return (
    <MemberAccessView
      isLoading={access.isLoading}
      isError={access.isError}
      data={access.data}
      onRetry={() => void access.refetch()}
      editor={editor}
    />
  );
}

/** Names the other sub-roles a change moved with it (dispensing carries prescriptions). */
function alsoChanged(groups: MemberAccess['groups'], keys: string[]): string {
  const label = (key: string) =>
    groups.flatMap((group) => group.subRoles).find((subRole) => subRole.key === key)?.label ?? key;
  return `Saved. This also changed: ${keys.map(label).join(', ')}.`;
}

/** The view itself, without the queries, so every state renders from plain props. */
export function MemberAccessView(access: {
  isLoading: boolean;
  isError: boolean;
  data: (Omit<MemberAccess, 'ticking'> & { ticking?: Ticking }) | undefined;
  onRetry: () => void;
  editor?: MemberAccessEditor;
}) {
  const [notice, setNotice] = useState<Notice>(null);
  if (access.isLoading) {
    return (
      <div className="space-y-3" aria-label="Loading what this person can do">
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  }
  if (access.isError || !access.data) {
    return (
      <div className="space-y-3" role="alert">
        <p className="text-sm text-text-muted">
          What this person can do could not be loaded. Nothing about their access has changed.
        </p>
        <Button variant="outline" onClick={access.onRetry}>
          Try again
        </Button>
      </div>
    );
  }

  const { member, ticking } = access.data;
  // An owner works at every branch without any grant, so that box reads as ticked.
  const groups = ticking?.targetIsOwner
    ? access.data.groups.map((group) => ({
        ...group,
        subRoles: group.subRoles.map((subRole) =>
          subRole.key === ALL_BRANCHES_SUB_ROLE_KEY ? { ...subRole, state: 'on' as const } : subRole
        ),
      }))
    : access.data.groups;
  const editor = ticking?.editing.allowed ? access.editor : undefined;
  return (
    <div className="space-y-4">
      <div className="space-y-1 text-sm">
        <p className="text-foreground">{roleSummary(member)}</p>
        {!SIGNIN_ALLOWED_STATUSES.has(member.status) ? (
          <p className="text-text-muted">
            {member.name} cannot sign in right now, so they cannot use any of this.
          </p>
        ) : null}
        {member.administrator ? (
          <p className="text-text-muted">{MEMBER_ACCESS_ADMIN_NOTES[member.administrator]}</p>
        ) : null}
        <p className="text-text-muted">
          {editor
            ? MEMBER_ACCESS_EDIT_NOTE
            : (ticking?.editing.reason ?? MEMBER_ACCESS_READ_ONLY_NOTE)}
        </p>
        <p
          role={notice?.error ? 'alert' : 'status'}
          aria-live="polite"
          className={notice?.error ? 'text-destructive' : 'text-foreground'}
        >
          {notice?.text ?? ''}
        </p>
      </div>
      {editor && ticking ? (
        <StartingRole ticking={ticking} groups={groups} editor={editor} onChanged={setNotice} />
      ) : null}
      <SubRoleGroups
        groups={groups}
        lockedNoteFor={(subRole) => lockedNote(ticking, subRole)}
        weighty={ticking?.weighty}
        personal={ticking?.personal}
        editor={editor}
        onChanged={setNotice}
      />
    </div>
  );
}

/** A row action that opens the view in a dialog. */
export function MemberAccessButton({ userId, name }: { userId: string; name: string }) {
  const [open, setOpen] = useState(false);
  // Long content: start at the top, not on the footer Close button.
  const titleRef = useRef<HTMLHeadingElement>(null);
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        What they can do<span className="sr-only">: {name}</span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-3xl"
          initialFocus={titleRef}
        >
          <DialogHeader>
            <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">
              What {name} can do
            </DialogTitle>
            <DialogDescription>
              Every sub-role in the pharmacy, grouped by the role it usually comes with. Ticked ones
              are what this person can do now.
            </DialogDescription>
          </DialogHeader>
          {open ? <MemberAccessPanel userId={userId} /> : null}
          <DialogFooter showCloseButton />
        </DialogContent>
      </Dialog>
    </>
  );
}

export function SubRoleGroups({
  groups,
  lockedNoteFor,
  roleNotes,
  weighty,
  personal,
  editor,
  onChanged,
}: {
  groups: MemberAccess['groups'];
  lockedNoteFor: (subRole: SubRole) => string | null;
  roleNotes?: Record<string, string>;
  weighty?: Readonly<Record<string, string>>;
  personal?: Ticking['personal'];
  editor?: Pick<MemberAccessEditor, 'pending' | 'setSubRole'>;
  onChanged: (notice: Notice) => void;
}) {
  const groupId = useId();
  return (
    <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
      {groups.map((group) => (
        <section
          key={group.roleKey}
          aria-labelledby={`${groupId}-${group.roleKey}`}
          className="min-w-0 border-t border-border-subtle pt-3"
        >
          <Eyebrow id={`${groupId}-${group.roleKey}`}>{group.roleName}</Eyebrow>
          <ul className="divide-y divide-border-subtle">
            {group.subRoles.map((subRole) => (
              <SubRoleRow
                key={subRole.key}
                subRole={subRole}
                locked={lockedNoteFor(subRole)}
                roleNote={roleNotes?.[subRole.key]}
                weightyLine={weighty?.[subRole.key]}
                personal={personal?.[subRole.key]}
                editor={editor}
                onChanged={onChanged}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
