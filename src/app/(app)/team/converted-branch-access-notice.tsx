'use client';

import { useState } from 'react';
import { format } from 'date-fns';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SectionCard } from '@/components/ui/section-card';
import { trpc } from '@/lib/trpc';
import { MemberAccessButton } from './member-access-panel';

/** OW2: how the owner is told what the conversion did. */
export const CONVERTED_BRANCH_ACCESS_COPY = {
  eyebrow: 'Owner review',
  title: 'Administrators who now work at every branch',
  body: 'Administrators used to reach every branch at the counter, in sales, ordering, cameras and inventory. In medicine setup, onboarding, imports, safety and supplier compliance they worked only at the branches they were assigned to. To keep anyone from being locked out, each person below was given “Work at every branch” as a personal exception, which covers what they could already do. Until you decide, it does not reach into medicine setup, onboarding, imports, safety or supplier compliance. “Keep access” confirms it with your PIN, clears the person from this list and also lets them work at every branch in those screens. Or open their access and untick it to limit them to the branches they are assigned to. Until you decide, the access ends if they stop being an administrator.',
  keep: 'Keep access',
  pinLabel: 'Your PIN, to keep access',
  notConvertedTitle: 'Administrators who were not converted',
  notConvertedBody:
    'These administrators did not get all-branches access, because a deny on everything, on all pharmacy access or on all-branches access would have cancelled it, or an earlier all-branches decision already existed. The reason is shown under each name. They work only at the branches they are assigned to. Open their access to change that.',
  limitTitle: 'Administrator access without a branch limit',
  limitBody:
    'These members have administrator access but are not administrators of the workspace. From the next update they will work only in the branches they are assigned to, unless you give them all-branches access. Open their access to decide.',
} as const;

/**
 * Shown to the owner only (the server returns nothing to anyone else): the members whose
 * all-branches access came from the administrator conversion. "Keep" is leaving it ticked,
 * "remove" is unticking it, both in the existing member access dialog.
 */
export function ConvertedBranchAccessNotice() {
  const utils = trpc.useUtils();
  const review = trpc.organizationAdmin.convertedBranchAccess.useQuery(undefined, {
    retry: false,
  });
  const keep = trpc.organizationAdmin.keepConvertedBranchAccess.useMutation({
    onSuccess: () => {
      setPin('');
      return utils.organizationAdmin.convertedBranchAccess.invalidate();
    },
  });
  const [pin, setPin] = useState('');
  const converted = review.data?.converted ?? [];
  const notConverted = review.data?.notConverted ?? [];
  const limited = review.data?.withoutBranchLimit ?? [];
  if (!converted.length && !notConverted.length && !limited.length) return null;
  return (
    <div className="space-y-4">
      {converted.length ? (
        <SectionCard
          eyebrow={CONVERTED_BRANCH_ACCESS_COPY.eyebrow}
          title={CONVERTED_BRANCH_ACCESS_COPY.title}
          aria-label="Converted all-branches access"
        >
          <p className="max-w-prose text-sm text-text-body">{CONVERTED_BRANCH_ACCESS_COPY.body}</p>
          <div className="mt-4 flex max-w-xs flex-col gap-1.5">
            <Label htmlFor="keep-access-pin">{CONVERTED_BRANCH_ACCESS_COPY.pinLabel}</Label>
            <Input
              id="keep-access-pin"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              className="min-h-11"
              value={pin}
              onChange={(event) => setPin(event.target.value)}
            />
          </div>
          <ul
            className="mt-4 divide-y divide-border-subtle border-t border-border-subtle"
            aria-label="Members with converted all-branches access"
          >
            {converted.map((member) => (
              <li
                key={member.userId}
                className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
              >
                <p className="min-w-0 truncate text-sm font-semibold text-foreground">
                  {member.name}
                </p>
                <div className="flex shrink-0 flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={keep.isPending || !pin}
                    onClick={() => keep.mutate({ userId: member.userId, pin })}
                  >
                    {CONVERTED_BRANCH_ACCESS_COPY.keep}
                    <span className="sr-only">: {member.name}</span>
                  </Button>
                  <MemberAccessButton userId={member.userId} name={member.name} />
                </div>
              </li>
            ))}
          </ul>
          {keep.error ? (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {keep.error.message}
            </p>
          ) : null}
        </SectionCard>
      ) : null}
      {notConverted.length ? (
        <SectionCard
          eyebrow={CONVERTED_BRANCH_ACCESS_COPY.eyebrow}
          title={CONVERTED_BRANCH_ACCESS_COPY.notConvertedTitle}
          aria-label="Administrators not converted"
        >
          <p className="max-w-prose text-sm text-text-body">
            {CONVERTED_BRANCH_ACCESS_COPY.notConvertedBody}
          </p>
          <ul
            className="mt-4 divide-y divide-border-subtle border-t border-border-subtle"
            aria-label="Administrators who were not converted"
          >
            {notConverted.map((member) => (
              <li
                key={member.userId}
                className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-foreground">{member.name}</p>
                  <p className="text-xs text-text-muted">{member.reason}</p>
                </div>
                <div className="shrink-0">
                  <MemberAccessButton userId={member.userId} name={member.name} />
                </div>
              </li>
            ))}
          </ul>
        </SectionCard>
      ) : null}
      {limited.length ? (
        <SectionCard
          eyebrow={CONVERTED_BRANCH_ACCESS_COPY.eyebrow}
          title={CONVERTED_BRANCH_ACCESS_COPY.limitTitle}
          aria-label="Administrator access without a branch limit"
        >
          <p className="max-w-prose text-sm text-text-body">
            {CONVERTED_BRANCH_ACCESS_COPY.limitBody}
          </p>
          <ul
            className="mt-4 divide-y divide-border-subtle border-t border-border-subtle"
            aria-label="Members with administrator access and no branch limit"
          >
            {limited.map((member) => (
              <li
                key={member.userId}
                className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-foreground">{member.name}</p>
                  {member.expiresAt ? (
                    <p className="text-xs text-text-muted">
                      Administrator access ends {format(new Date(member.expiresAt), 'd MMM yyyy')}
                    </p>
                  ) : null}
                </div>
                <div className="shrink-0">
                  <MemberAccessButton userId={member.userId} name={member.name} />
                </div>
              </li>
            ))}
          </ul>
        </SectionCard>
      ) : null}
    </div>
  );
}
