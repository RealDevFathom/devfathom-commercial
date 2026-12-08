'use client';

import { useMemo, useState } from 'react';
import { KeyRound, Loader2 } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { StatusPill } from '@/components/ui/status-pill';
import { trpc } from '@/lib/trpc';
import { encodeQrCode } from '@/lib/qr-code';

/** The otpauth:// URI as a scannable QR code (SVG, one path, theme-safe light quiet zone). */
export function AuthenticatorQrCode({ uri }: { uri: string }) {
  const svg = useMemo(() => {
    try {
      const modules = encodeQrCode(uri);
      const quiet = 4;
      const size = modules.length + quiet * 2;
      let path = '';
      modules.forEach((row, y) =>
        row.forEach((dark, x) => {
          if (dark) path += `M${x + quiet} ${y + quiet}h1v1h-1z`;
        })
      );
      return { size, path };
    } catch {
      return null;
    }
  }, [uri]);
  if (!svg) return null;
  // Exception to the token rule: scanners need dark modules on a light quiet zone in both
  // themes, so the QR code keeps fixed black-on-white whatever the theme.
  return (
    <svg
      role="img"
      aria-label="QR code for your authenticator app"
      viewBox={`0 0 ${svg.size} ${svg.size}`}
      className="h-44 w-44 rounded-[var(--radius-xs)] border border-border bg-white"
      shapeRendering="crispEdges"
    >
      <path d={svg.path} fill="#000" />
    </svg>
  );
}

/** DEV-961: the one-time recovery codes, shown once after a confirmed set-up. */
export function RecoveryCodeList({ codes }: { codes: string[] }) {
  return (
    <ul
      aria-label="Recovery codes"
      className="grid grid-cols-2 gap-2 rounded-[var(--radius-sm)] border border-border bg-surface-card p-3"
    >
      {codes.map((code) => (
        <li key={code} className="font-mono text-xs tabular-nums text-foreground">
          {code}
        </li>
      ))}
    </ul>
  );
}

/**
 * DEV-879: the member's authenticator for manager and owner approvals. Enrolling turns off
 * their fixed approval PIN; the owner or an administrator handles recovery; the owner can
 * require an authenticator for every approval in the organization.
 * DEV-961: required by default; set-up issues recovery codes; the owner confirms turning
 * the requirement off with their own code, or their password and an acknowledgement.
 */
export function ApprovalAuthenticatorSection() {
  const utils = trpc.useUtils();
  const status = trpc.approvalAuthenticator.getStatus.useQuery();
  const [enrolling, setEnrolling] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);

  const begin = trpc.approvalAuthenticator.beginEnrollment.useMutation({
    onSuccess: (data) => {
      setEnrolling(data);
      setCode('');
      setPassword('');
      setError('');
    },
    onError: (e) => setError(e.message),
  });
  const confirm = trpc.approvalAuthenticator.confirmEnrollment.useMutation({
    onSuccess: (result) => {
      setEnrolling(null);
      setCode('');
      setError('');
      setRecoveryCodes(result.recoveryCodes);
      void utils.approvalAuthenticator.invalidate();
    },
    onError: (e) => setError(e.message),
  });
  const [withoutPin, setWithoutPin] = useState<{ id: string; name: string }[]>([]);
  const [confirmingOn, setConfirmingOn] = useState(false);
  const setRequired = trpc.approvalAuthenticator.setRequired.useMutation({
    onSuccess: (result) => {
      setConfirmingOn(false);
      setWithoutPin(result.withoutPin);
      void utils.approvalAuthenticator.getStatus.invalidate();
    },
    onError: (e) => setError(e.message),
  });
  const [turningOff, setTurningOff] = useState(false);

  const data = status.data;

  return (
    <Card className="border-border/60">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-[15px] font-semibold text-foreground">
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-muted">
            <KeyRound className="h-3.5 w-3.5 text-foreground" aria-hidden />
          </div>
          Authenticator for approvals
        </CardTitle>
        <p className="mt-1 text-xs text-muted-foreground">
          Approve refunds, discounts and other manager or owner actions with a code that changes
          every 30 seconds, instead of a fixed PIN. This one is for approving refunds and discounts;
          it is separate from the Two-Factor Authentication card, which is for signing in. You can
          read the code to the cashier by phone. Approvals need the counter to be online. While the
          owner has it turned off, approvals take each person&apos;s permanent PIN instead.
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && (
          <p
            role="alert"
            className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {error}
          </p>
        )}

        {status.isLoading ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading…
          </p>
        ) : status.isError || !data ? (
          <p className="text-sm text-muted-foreground">
            Approval authenticator status could not be loaded. Refresh the page to try again.
          </p>
        ) : data.enrolled ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <StatusPill status="active" label="Set up" />
              <p className="text-sm text-muted-foreground">
                {data.required
                  ? 'Your PIN is no longer accepted for approvals. Enter the code from your app instead.'
                  : 'The owner has turned the authenticator off, so approvals take your permanent PIN for now. Your app stays set up: its codes work again as soon as the owner turns it back on.'}{' '}
                If you lose your phone, use a recovery code below or ask the owner or an
                administrator to reset it.
              </p>
            </div>
            {recoveryCodes ? (
              <div className="space-y-2">
                <p className="text-sm font-medium text-foreground">Save your recovery codes</p>
                <p className="text-xs text-muted-foreground">
                  Each code works once and lets you set up the app again on a new phone. They are
                  shown only now.
                </p>
                <RecoveryCodeList codes={recoveryCodes} />
                <Button size="sm" variant="outline" onClick={() => setRecoveryCodes(null)}>
                  I have saved them
                </Button>
              </div>
            ) : (
              <>
                <UseRecoveryCode
                  codesLeft={data.recoveryCodesLeft}
                  passwordless={data.passwordless === true}
                />
                <MakeNewRecoveryCodes
                  passwordless={data.passwordless === true}
                  onDone={setRecoveryCodes}
                />
              </>
            )}
          </div>
        ) : enrolling ? (
          <div className="space-y-3">
            <ol
              aria-label="Set up an authenticator for approvals"
              className="list-decimal space-y-2 pl-5 text-sm text-muted-foreground"
            >
              <li>
                Open an authenticator app on your phone, such as Google Authenticator or Microsoft
                Authenticator.
              </li>
              <li>Scan this QR code, or add an account with the setup key below.</li>
              <li>
                Enter the 6-digit code the app shows, then select &quot;Verify &amp; turn on&quot;.
              </li>
            </ol>
            <AuthenticatorQrCode uri={enrolling.otpauthUri} />
            <div>
              <p className="mb-1 font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
                Setup key
              </p>
              <code className="block rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs break-all text-foreground">
                {enrolling.secret}
              </code>
            </div>
            <label
              htmlFor="approval-authenticator-code"
              className="block text-xs font-medium text-foreground"
            >
              6-digit code from your app
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="approval-authenticator-code"
                autoComplete="one-time-code"
                inputMode="numeric"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                placeholder="123456"
                aria-invalid={Boolean(error) || undefined}
                className="w-32"
              />
              <Button
                onClick={() => confirm.mutate({ token: code })}
                disabled={code.length !== 6 || confirm.isPending}
              >
                {confirm.isPending ? 'Verifying…' : 'Verify & turn on'}
              </Button>
              <Button variant="ghost" onClick={() => setEnrolling(null)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : data.available ? (
          <div className="flex flex-wrap items-end gap-3">
            <StatusPill status="neutral" label={data.required ? 'Required' : 'Not set up'} />
            {data.passwordless !== true && (
              <div className="w-full space-y-1 sm:w-auto">
                <label
                  htmlFor="approval-authenticator-password"
                  className="block text-xs font-medium text-foreground"
                >
                  Your current password
                </label>
                <Input
                  id="approval-authenticator-password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="sm:w-56"
                />
              </div>
            )}
            <Button
              onClick={() =>
                begin.mutate(data.passwordless === true ? {} : { currentPassword: password })
              }
              disabled={(data.passwordless !== true && !password) || begin.isPending}
            >
              {begin.isPending ? 'Starting…' : 'Set up authenticator'}
            </Button>
            {data.required && (
              <p className="w-full text-sm text-muted-foreground">
                Your organization requires an authenticator for approvals. Your PIN will not approve
                anything until you set one up.
              </p>
            )}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Approval authenticators are not available until the server encryption key is configured.
          </p>
        )}

        {data?.isOwner && (
          <div className="flex items-start justify-between gap-4 border-t border-border pt-4">
            <div>
              <p
                id="require-approval-authenticator"
                className="text-sm font-medium text-foreground"
              >
                Require authenticator for approvals
              </p>
              <p className="text-xs text-muted-foreground">
                On by default. Approvals take a code from each person&apos;s authenticator app, not
                a fixed PIN. Anyone who can approve must set up the app before their account works.
                Staff with no login keep their PIN. Off: everyone approves with their permanent PIN,
                and app codes are not accepted; apps stay set up for when you turn it back on.
              </p>
            </div>
            <Switch
              aria-labelledby="require-approval-authenticator"
              checked={(data.required && !turningOff) || (!data.required && confirmingOn)}
              disabled={setRequired.isPending}
              onCheckedChange={(required) => {
                setError('');
                if (required) {
                  // Nothing changes until the owner has seen who will be asked and confirms.
                  setTurningOff(false);
                  setConfirmingOn(true);
                } else {
                  setConfirmingOn(false);
                  setTurningOff(true);
                }
              }}
            />
          </div>
        )}

        {data?.isOwner && !data.required && confirmingOn && (
          <TurnOnAuthenticator
            pending={setRequired.isPending}
            onCancel={() => setConfirmingOn(false)}
            onConfirm={() => setRequired.mutate({ required: true, confirmed: true })}
          />
        )}

        {data?.isOwner && data.required && turningOff && (
          <TurnOffAuthenticator
            ownerEnrolled={data.enrolled}
            passwordless={data.passwordless === true}
            pending={setRequired.isPending}
            onCancel={() => setTurningOff(false)}
            onConfirm={(confirmation) =>
              setRequired.mutate(
                { required: false, ...confirmation },
                { onSuccess: () => setTurningOff(false) }
              )
            }
          />
        )}

        {data?.isOwner && !data.required && withoutPin.length > 0 && (
          <div role="status" className="space-y-1 border-t border-border pt-4">
            <p className="text-sm font-medium text-foreground">These people have no PIN yet</p>
            <p className="text-xs text-muted-foreground">
              They can approve but have no permanent PIN, so they cannot approve until they set one.
              Each was sent a notice asking them to set one.
            </p>
            <ul className="text-sm text-text-body">
              {withoutPin.map((member) => (
                <li key={member.id}>{member.name}</li>
              ))}
            </ul>
          </div>
        )}

        {data?.canManage && (
          <ApprovalAuthenticatorRecovery passwordless={data.passwordless === true} />
        )}
      </CardContent>
    </Card>
  );
}

/**
 * DEV-961: what turning the requirement off means, confirmed by the owner with their own current
 * code, or (before they have set up an app) their password and an acknowledgement.
 */
function TurnOffAuthenticator({
  ownerEnrolled,
  passwordless,
  pending,
  onCancel,
  onConfirm,
}: {
  ownerEnrolled: boolean;
  /** DEV-961: signs in only by single sign-on: a fresh sign-in stands in for the password. */
  passwordless: boolean;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (
    confirmation: { code: string } | { currentPassword?: string; acknowledged: true }
  ) => void;
}) {
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  return (
    <div
      role="group"
      aria-labelledby="turn-off-authenticator-title"
      className="space-y-3 rounded-[var(--radius-sm)] border border-destructive/40 bg-destructive/5 p-3"
    >
      <p id="turn-off-authenticator-title" className="text-sm font-medium text-foreground">
        Turn off the authenticator for approvals?
      </p>
      <p className="text-xs text-text-body">
        Approvals will take each person&apos;s permanent PIN again, including people who set up the
        app: app codes are not accepted while it is off. Anyone who sees or is told a PIN can
        approve refunds, discounts and other actions with it until it is changed. Members will no
        longer be asked to set up the app; apps already set up stay set up, so turning it back on
        restores codes without a new set-up. Anyone who can approve and has no PIN yet is asked to
        set one. This change is recorded in the audit log.
      </p>
      {ownerEnrolled ? (
        <label className="block text-xs font-medium text-foreground">
          Current code from your authenticator app
          <Input
            autoComplete="one-time-code"
            inputMode="numeric"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            className="mt-1 block w-32"
          />
        </label>
      ) : (
        <>
          {passwordless ? (
            <p className="text-xs text-text-body">
              You sign in with your organization&apos;s single sign-on, so a sign-in in the last 15
              minutes confirms it is you.
            </p>
          ) : (
            <label className="block text-xs font-medium text-foreground">
              Your current password
              <Input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mt-1 block sm:w-56"
              />
            </label>
          )}
          <label className="flex items-start gap-2 text-xs text-text-body">
            <Checkbox
              className="mt-0.5"
              checked={acknowledged}
              onCheckedChange={(checked) => setAcknowledged(checked === true)}
            />
            I understand that approvals will use permanent PINs.
          </label>
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="destructive"
          disabled={
            pending ||
            (ownerEnrolled ? code.length !== 6 : (!passwordless && !password) || !acknowledged)
          }
          onClick={() =>
            onConfirm(
              ownerEnrolled
                ? { code }
                : passwordless
                  ? { acknowledged: true }
                  : { currentPassword: password, acknowledged: true }
            )
          }
        >
          {pending ? 'Turning off…' : 'Turn off and use PINs'}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Keep it on
        </Button>
      </div>
    </div>
  );
}

/** DEV-961: a member who lost their phone uses a recovery code to set the app up again. */
function UseRecoveryCode({
  codesLeft,
  passwordless,
}: {
  codesLeft: number;
  passwordless: boolean;
}) {
  const utils = trpc.useUtils();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');
  const use = trpc.approvalAuthenticator.useRecoveryCode.useMutation({
    onSuccess: () => {
      setOpen(false);
      setCode('');
      setPassword('');
      setMessage('');
      void utils.approvalAuthenticator.invalidate();
      window.location.reload();
    },
    onError: (e) => setMessage(e.message),
  });
  if (!open)
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-xs text-muted-foreground">
          {codesLeft === 1 ? '1 recovery code left.' : `${codesLeft} recovery codes left.`}
        </p>
        {codesLeft > 0 && (
          <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
            Lost your phone? Use a recovery code
          </Button>
        )}
      </div>
    );
  return (
    <div className="space-y-2 rounded-[var(--radius-sm)] border border-border p-3">
      <p className="text-xs text-text-body">
        Using a recovery code removes your current authenticator. You then set up the app again on
        your new phone before you can approve anything.
      </p>
      {message && (
        <p role="alert" className="text-xs text-destructive">
          {message}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <label className="block text-xs font-medium text-foreground">
          Recovery code
          <Input
            autoComplete="off"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            className="mt-1 block w-40 font-mono"
          />
        </label>
        {!passwordless && (
          <label className="block text-xs font-medium text-foreground">
            Your current password
            <Input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 block w-44"
            />
          </label>
        )}
        <Button
          size="sm"
          disabled={!code || (!passwordless && !password) || use.isPending}
          onClick={() => use.mutate(passwordless ? { code } : { code, currentPassword: password })}
        >
          {use.isPending ? 'Checking…' : 'Use code'}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Owner and administrators: reset a member's approval authenticator when they lose their phone. */
function ApprovalAuthenticatorRecovery({ passwordless }: { passwordless: boolean }) {
  const utils = trpc.useUtils();
  const members = trpc.approvalAuthenticator.members.useQuery();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');
  const reset = trpc.approvalAuthenticator.resetForMember.useMutation({
    onSuccess: () => {
      setConfirming(null);
      setPassword('');
      setMessage('Reset. The member can set up a new authenticator.');
      void utils.approvalAuthenticator.invalidate();
    },
    onError: (e) => setMessage(e.message),
  });
  const enrolled = (members.data ?? []).filter((member) => member.enrolled);
  const terminalOnly = trpc.approvalAuthenticator.terminalOnlyApprovers.useQuery();

  return (
    <div className="space-y-2 border-t border-border pt-4">
      <p className="text-sm font-medium text-foreground">Reset a member&apos;s authenticator</p>
      {message && (
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
      )}
      {members.isLoading ? (
        <p className="text-xs text-muted-foreground">Loading members…</p>
      ) : members.isError ? (
        <p className="text-xs text-muted-foreground">Members could not be loaded.</p>
      ) : enrolled.length === 0 ? (
        <p className="text-xs text-muted-foreground">No member has set up an authenticator yet.</p>
      ) : (
        <ul className="divide-y divide-border rounded-[var(--radius-sm)] border border-border">
          {enrolled.map((member) => (
            <li
              key={member.id}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
            >
              <span className="text-sm text-foreground">{member.name}</span>
              {member.canReset === false ? (
                <span className="text-xs text-muted-foreground">
                  {member.isSelf
                    ? 'Only the owner can reset yours'
                    : 'Only the owner can reset this member'}
                </span>
              ) : confirming === member.id ? (
                <span className="flex flex-wrap items-center gap-2">
                  <span className="w-full text-xs text-muted-foreground">
                    {member.name} will not be able to approve anything until they set up the app
                    again, and their recovery codes stop working. They will be told you reset it.
                  </span>
                  {/* DEV-961: with single sign-on only, a fresh sign-in confirms it is you. */}
                  {!passwordless && (
                    <Input
                      type="password"
                      autoComplete="current-password"
                      aria-label="Your current password"
                      placeholder="Your current password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="h-7 w-44 text-xs"
                    />
                  )}
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={(!passwordless && !password) || reset.isPending}
                    onClick={() =>
                      reset.mutate(
                        passwordless
                          ? { userId: member.id }
                          : { userId: member.id, currentPassword: password }
                      )
                    }
                  >
                    Confirm reset
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setConfirming(null);
                      setPassword('');
                    }}
                  >
                    Cancel
                  </Button>
                </span>
              ) : (
                <Button size="sm" variant="outline" onClick={() => setConfirming(member.id)}>
                  Reset
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {(terminalOnly.data?.length ?? 0) > 0 && (
        <div className="space-y-1 pt-2">
          <p className="text-sm font-medium text-foreground">
            Cannot use an authenticator: no login
          </p>
          <p className="text-xs text-muted-foreground">
            These staff sign in only at a terminal, so they cannot set up the app. They keep
            approving with their PIN. Give them a login to move them to the app.
          </p>
          <ul className="divide-y divide-border rounded-[var(--radius-sm)] border border-border">
            {terminalOnly.data!.map((profile) => (
              <li key={profile.id} className="px-3 py-2 text-sm text-foreground">
                {profile.displayName}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Turning the requirement on locks every approver out until they set up the app: say so first. */
function TurnOnAuthenticator({
  pending,
  onCancel,
  onConfirm,
}: {
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const who = trpc.approvalAuthenticator.whoWillBeAsked.useQuery();
  const people = who.data?.members ?? [];
  return (
    <div
      role="group"
      aria-labelledby="turn-on-authenticator-title"
      className="space-y-3 rounded-[var(--radius-sm)] border border-border p-3"
    >
      <p id="turn-on-authenticator-title" className="text-sm font-medium text-foreground">
        Turn on the authenticator for approvals?
      </p>
      <p className="text-xs text-text-body">
        Approvals will take a code from each person&apos;s app, not a PIN. Everyone listed below
        will be asked to set up the app and cannot work until they have.
      </p>
      {who.isLoading ? (
        <p className="text-xs text-muted-foreground">Loading who will be asked…</p>
      ) : who.isError ? (
        <p className="text-xs text-destructive">
          Who will be asked could not be loaded. Try again before turning it on.
        </p>
      ) : people.length === 0 ? (
        <p className="text-xs text-muted-foreground">Nobody needs to set up the app.</p>
      ) : (
        <ul aria-label="People who will be asked" className="text-sm text-text-body">
          {people.map((member) => (
            <li key={member.id}>{member.name}</li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <Button disabled={pending || who.isLoading || who.isError} onClick={onConfirm}>
          {pending ? 'Turning on…' : 'Turn on'}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Make a new set of recovery codes; the old set stops working. */
function MakeNewRecoveryCodes({
  passwordless,
  onDone,
}: {
  passwordless: boolean;
  onDone: (codes: string[]) => void;
}) {
  const utils = trpc.useUtils();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');
  const make = trpc.approvalAuthenticator.regenerateRecoveryCodes.useMutation({
    onSuccess: (result) => {
      setOpen(false);
      setPassword('');
      setMessage('');
      onDone(result.recoveryCodes);
      void utils.approvalAuthenticator.invalidate();
    },
    onError: (e) => setMessage(e.message),
  });
  if (!open)
    return (
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Make new recovery codes
      </Button>
    );
  return (
    <div className="space-y-2 rounded-[var(--radius-sm)] border border-border p-3">
      <p className="text-xs text-text-body">
        New codes replace your old ones, which stop working. They are shown once, so save them.
      </p>
      {message && (
        <p role="alert" className="text-xs text-destructive">
          {message}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-2">
        {!passwordless && (
          <label className="block text-xs font-medium text-foreground">
            Your current password
            <Input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 block w-44"
            />
          </label>
        )}
        <Button
          size="sm"
          disabled={(!passwordless && !password) || make.isPending}
          onClick={() => make.mutate(passwordless ? {} : { currentPassword: password })}
        >
          {make.isPending ? 'Making…' : 'Make new codes'}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
