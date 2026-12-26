'use client';

import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { ReviewReleaseState } from '@/lib/pharmacy/review-release';
import { Field, fieldClass } from './field';

export type ReviewKind = 'VERIFY' | 'CLARIFY' | 'REFUSE' | 'OVERRIDE' | 'COUNSEL' | 'SIGN';

export function QueueActions({
  canApprove,
  release = 'in review',
  pending = false,
  disabled = false,
  onDirtyChange,
  onAction,
}: {
  canApprove: boolean;
  release?: ReviewReleaseState;
  pending?: boolean;
  disabled?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onAction: (kind: ReviewKind, reason?: string) => void | Promise<void>;
}) {
  const [mode, setMode] = useState<ReviewKind | null>(null);
  const [updating, setUpdating] = useState(false);
  const [reason, setReason] = useState('');
  const [checks, setChecks] = useState([false, false, false]);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const locked = pending || submitting || disabled;
  const reasonRequired = mode === 'CLARIFY' || mode === 'REFUSE' || mode === 'OVERRIDE';
  const counselReady = mode !== 'COUNSEL' || checks.every(Boolean);
  const canSign = release === 'in review';

  async function confirm() {
    if (
      !canApprove ||
      locked ||
      submittingRef.current ||
      !mode ||
      (mode === 'SIGN' && !canSign) ||
      (reasonRequired && !reason.trim()) ||
      !counselReady
    )
      return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await onAction(
        mode,
        reason.trim() || (mode === 'COUNSEL' ? 'Counselling checklist completed.' : undefined)
      );
      setMode(null);
      setUpdating(false);
      setReason('');
      setChecks([false, false, false]);
      onDirtyChange?.(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Decision could not be recorded.');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  // A later safety concern can still hold a signed prescription. Make that a deliberate
  // follow-up, separate from the routine steps for releasing a medicine.
  if (release === 'signed' && (!updating || !canApprove)) {
    return (
      <div className="space-y-3">
        <p role="status" className="text-sm text-text-muted">
          This review is signed. No further signature is needed. Check the bill at the Counter.
        </p>
        {canApprove ? (
          <Button
            type="button"
            variant="outline"
            size="touch"
            disabled={locked}
            onClick={() => setUpdating(true)}
          >
            Add a clinical update
          </Button>
        ) : null}
      </div>
    );
  }

  if (!canApprove) {
    return (
      <p
        role="note"
        className="rounded-sm border border-warning/30 bg-warning/10 p-3 text-sm text-text-strong"
      >
        You requested this check and cannot approve or sign it here. Ask another pharmacist to
        review it.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      {release === 'signed' ? (
        <p className="text-sm text-text-muted">
          A new refusal puts this prescription line on hold across all bills. Give a reason and
          alert the Counter.
        </p>
      ) : release === 'refused' ? (
        <p className="text-sm text-text-muted">
          This prescription line is on hold. Only an independent pharmacist with the safety
          permission can release it with a reasoned override.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2" role="group" aria-label="Review actions">
        {(['VERIFY', 'CLARIFY', 'REFUSE', 'OVERRIDE', 'COUNSEL', 'SIGN'] as const).map((kind) =>
          kind === 'SIGN' && !canSign ? null : (
            <Button
              key={kind}
              type="button"
              size="touch"
              variant={kind === 'REFUSE' ? 'destructive' : mode === kind ? 'default' : 'outline'}
              disabled={locked}
              onClick={() => {
                setMode(kind);
                setReason('');
                setError(null);
                onDirtyChange?.(true);
              }}
            >
              {kind[0] + kind.slice(1).toLowerCase()}
            </Button>
          )
        )}
      </div>
      {reasonRequired ? (
        <Field
          label={
            mode === 'CLARIFY'
              ? 'Note back to counter'
              : `${mode === 'REFUSE' ? 'Refusal' : 'Override'} reason`
          }
        >
          <textarea
            autoFocus
            required
            disabled={locked}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className={`${fieldClass} min-h-24 py-3`}
          />
        </Field>
      ) : null}
      {mode === 'COUNSEL' ? (
        <fieldset className="grid gap-2">
          <legend className="mb-1 text-sm font-semibold">Counselling checklist</legend>
          {[
            'Directions and duration explained',
            'Key risks and storage explained',
            'Patient questions answered',
          ].map((label, index) => (
            <label
              key={label}
              className="flex min-h-11 items-center gap-3 rounded-sm border border-border-subtle px-3 text-sm"
            >
              <input
                type="checkbox"
                disabled={locked}
                checked={checks[index]}
                onChange={(e) =>
                  setChecks((current) =>
                    current.map((value, item) => (item === index ? e.target.checked : value))
                  )
                }
              />
              {label}
            </label>
          ))}
        </fieldset>
      ) : null}
      {mode && (mode !== 'SIGN' || canSign) ? (
        <Button
          type="button"
          size="touch"
          disabled={locked || (reasonRequired && !reason.trim()) || !counselReady}
          onClick={() => void confirm()}
        >
          {pending || submitting ? 'Recording…' : `Confirm ${mode.toLowerCase()}`}
        </Button>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {mode === 'OVERRIDE' ? (
        <p className="text-xs text-text-muted">
          {release === 'refused'
            ? 'Confirming this override signs the release. Only proceed if you have independently reviewed the refusal.'
            : 'This note does not sign the release. Check the current status before supplying the medicine.'}
        </p>
      ) : null}
    </div>
  );
}
