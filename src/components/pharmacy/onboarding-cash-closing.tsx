'use client';

/**
 * DEV-958: the owner's plain setup step for how cash is closed. Close cash once a day (the
 * default) or every shift, and the hour the business day ends. It writes through the same two
 * procedures as the branch settings (`setCashMode` and `saveDayEndHour`), so there is one
 * source of truth; the branch settings screen stays the place to change it later.
 */
import { useId, useState } from 'react';
import Link from 'next/link';

import { Button, buttonVariants } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { SectionCard } from '@/components/ui/section-card';
import { SelectField } from '@/components/ui/select-field';
import {
  PHARMACY_DEFAULT_DAY_END_HOUR,
  PHARMACY_MAX_DAY_END_HOUR,
  pharmacyDayEndLabel,
} from '@/lib/pharmacy/business-day';
import { trpc } from '@/lib/trpc';
import { cn } from '@/lib/utils';

type Branch = { id: string; name: string; code: string; cashShiftsEnabled: boolean };
type Mode = 'day' | 'shift';

const HOURS = Array.from(
  { length: PHARMACY_MAX_DAY_END_HOUR - PHARMACY_DEFAULT_DAY_END_HOUR + 1 },
  (_, index) => PHARMACY_DEFAULT_DAY_END_HOUR + index
);

const OPTIONS: ReadonlyArray<{ value: Mode; label: string; help: string }> = [
  {
    value: 'day',
    label: 'Close cash once a day',
    help: 'One cash count when you close the day. The simplest choice, and right for most pharmacies.',
  },
  {
    value: 'shift',
    label: 'Close cash every shift',
    help: 'Each cashier counts their drawer when their shift ends, before the day is closed.',
  },
];

function BranchClosing({ branch }: { branch: Branch }) {
  const id = useId();
  const utils = trpc.useUtils();
  const hourQuery = trpc.pharmacySales.dayEndHour.useQuery(
    { branchId: branch.id },
    { retry: false }
  );
  const setMode = trpc.pharmacyBranchAssignments.setCashMode.useMutation();
  const saveHour = trpc.pharmacySales.saveDayEndHour.useMutation();
  const [modeDraft, setModeDraft] = useState<Mode | null>(null);
  const [hourDraft, setHourDraft] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState('');

  const savedMode: Mode = branch.cashShiftsEnabled ? 'shift' : 'day';
  const mode = modeDraft ?? savedMode;
  const hourData = hourQuery.data;
  const savedHour = hourData?.scheduledHour ?? PHARMACY_DEFAULT_DAY_END_HOUR;
  const hour = hourDraft ?? savedHour;
  const modeChanged = mode !== savedMode;
  const hourChanged = !!hourData && hourDraft !== null && hourDraft !== savedHour;
  const busy = setMode.isPending || saveHour.isPending;

  async function submit() {
    if (busy || (!modeChanged && !hourChanged)) return;
    setNotice('');
    setProblem('');
    let modeSaved = false;
    try {
      if (modeChanged) {
        await setMode.mutateAsync({ branchId: branch.id, enabled: mode === 'shift' });
        modeSaved = true;
      }
      setModeDraft(null);
      await utils.pharmacyBranchAssignments.cashModes.invalidate();
      if (hourChanged && hourData && hourDraft !== null)
        await saveHour.mutateAsync({
          branchId: branch.id,
          revision: hourData.revision,
          dayEndsAtHour: hourDraft,
        });
      setHourDraft(null);
      await hourQuery.refetch();
      setNotice(`Saved for ${branch.name}.`);
    } catch (error) {
      const reason =
        error instanceof Error && error.message ? error.message : 'That could not be saved.';
      // Say only what is true: the choice is written first, then the hour, so a failure may
      // come after the choice was already saved.
      setProblem(
        !modeSaved
          ? `Nothing was saved. ${reason} Try again.`
          : hourChanged
            ? `Your cash closing choice was saved, but the time the business day ends was not. ${reason} Try again.`
            : `Your cash closing choice was saved, but this page could not refresh. ${reason} Reload the page to see it.`
      );
    }
  }

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-text-strong">
          {branch.name} ({branch.code})
        </legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {OPTIONS.map((option) => (
            <label
              key={option.value}
              className="flex min-h-11 cursor-pointer items-start gap-3 rounded-sm border border-border-default bg-surface-card p-3 text-sm transition-colors hover:bg-surface-sunken has-[:checked]:border-border-strong has-[:checked]:bg-surface-sunken has-[:checked]:ring-1 has-[:checked]:ring-border-strong has-[:focus-visible]:border-ring has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/30 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60"
            >
              <input
                type="radio"
                name={`${id}-mode`}
                className="mt-0.5 size-4 shrink-0 accent-primary"
                checked={mode === option.value}
                disabled={busy}
                onChange={() => {
                  setNotice('');
                  setProblem('');
                  setModeDraft(option.value);
                }}
              />
              <span className="min-w-0">
                <span className="block font-medium text-text-strong">{option.label}</span>
                <span className="mt-1 block text-text-body">{option.help}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {hourData ? (
        <div className="space-y-2">
          <Label htmlFor={`${id}-hour`}>The business day ends at</Label>
          <SelectField
            id={`${id}-hour`}
            aria-describedby={`${id}-hour-help`}
            className="min-h-11 w-full sm:max-w-xs"
            disabled={busy}
            value={String(hour)}
            onChange={(event) => {
              setNotice('');
              setProblem('');
              setHourDraft(Number(event.target.value));
            }}
          >
            {HOURS.map((value) => (
              <option key={value} value={value}>
                {pharmacyDayEndLabel(value)}
              </option>
            ))}
          </SelectField>
          <p id={`${id}-hour-help`} className="text-sm text-text-muted">
            Open past midnight? Pick a later hour so late sales stay on the same day. Most
            pharmacies keep midnight.
          </p>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          className="min-h-11"
          type="submit"
          disabled={busy || (!modeChanged && !hourChanged)}
        >
          {busy ? 'Saving…' : 'Save'}
        </Button>
      </div>
      {problem ? (
        <p className="text-sm text-destructive" role="alert">
          {problem}
        </p>
      ) : null}
      {notice ? (
        <p className="text-sm text-text-body" role="status">
          {notice}
        </p>
      ) : null}
    </form>
  );
}

export function OnboardingCashClosing() {
  const modes = trpc.pharmacyBranchAssignments.cashModes.useQuery();
  // Only the owner may choose; anyone else gets nothing here.
  if (modes.data === null) return null;
  return (
    <SectionCard eyebrow="Cash" title="How you close cash" titleLevel={2}>
      {modes.isError ? (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">
            The cash closing choices could not be loaded.
          </p>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => void modes.refetch()}
            disabled={modes.isFetching}
          >
            Try again
          </Button>
        </div>
      ) : !modes.data ? (
        <p className="text-sm text-text-muted" role="status">
          Loading…
        </p>
      ) : !modes.data.length ? (
        <p className="text-sm text-text-muted">Add a branch to choose how it closes cash.</p>
      ) : (
        <div className="space-y-5">
          <p className="text-sm text-text-body">
            Choose how your pharmacy counts and closes its cash. Not sure? Keep &ldquo;once a
            day&rdquo;. You can change this later in branch settings.
          </p>
          {modes.data.map((branch) => (
            <BranchClosing key={branch.id} branch={branch} />
          ))}
          <Link
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
            href="/pharmacy/settings/branches"
          >
            Open branch settings
          </Link>
        </div>
      )}
    </SectionCard>
  );
}
