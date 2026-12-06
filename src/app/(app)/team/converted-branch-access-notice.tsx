'use client';

import { format } from 'date-fns';
import { SectionCard } from '@/components/ui/section-card';
import { trpc } from '@/lib/trpc';
import { MemberAccessButton } from './member-access-panel';

/** OW2: how the owner is told what the conversion did. */
export const CONVERTED_BRANCH_ACCESS_COPY = {
  eyebrow: 'Owner review',
  title: 'Administrators who now work at every branch',
  body: 'Administrators used to reach every branch automatically. To keep anyone from being locked out, each person below was given “Work at every branch” as a personal exception. Open their access and untick it to limit them to the branches they are assigned to, or leave it to keep it.',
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
  const review = trpc.organizationAdmin.convertedBranchAccess.useQuery(undefined, {
    retry: false,
  });
  const converted = review.data?.converted ?? [];
  const limited = review.data?.withoutBranchLimit ?? [];
  if (!converted.length && !limited.length) return null;
  return (
    <div className="space-y-4">
      {converted.length ? (
        <SectionCard
          eyebrow={CONVERTED_BRANCH_ACCESS_COPY.eyebrow}
          title={CONVERTED_BRANCH_ACCESS_COPY.title}
          aria-label="Converted all-branches access"
        >
          <p className="max-w-prose text-sm text-text-body">{CONVERTED_BRANCH_ACCESS_COPY.body}</p>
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
