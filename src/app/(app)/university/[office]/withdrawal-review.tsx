import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { reviewWithdrawal } from '../actions';

type Impact = Awaited<ReturnType<typeof reviewWithdrawal>>;

export function WithdrawalReview({
  label,
  program,
  confirmation,
  disabled,
  onCancel,
}: {
  label: string;
  program: string;
  confirmation: string;
  disabled: boolean;
  onCancel: () => void;
}) {
  const [impact, setImpact] = useState<Impact>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!program) return;
    let current = true;
    reviewWithdrawal(program).then(
      (result) => {
        if (current) setImpact(result);
      },
      () => {
        if (current) setFailed(true);
      }
    );
    return () => {
      current = false;
    };
  }, [program]);

  return (
    <fieldset className="grid min-w-0 grid-cols-1 gap-3 rounded-md border border-border-default p-4 text-sm">
      <legend className="px-1 font-semibold">Review program withdrawal</legend>
      {!program ? (
        <p role="status">Choose a student program to review the withdrawal.</p>
      ) : failed ? (
        <p role="alert">
          Could not verify this program. Cancel and select the active program again.
        </p>
      ) : impact ? (
        <>
          <p className="font-semibold">
            {impact.learner} · {impact.program}
          </p>
          <dl className="grid gap-2">
            <div>
              <dt className="font-medium">Sections and waitlists to leave</dt>
              <dd>{impact.sections.join(', ') || 'None'}</dd>
            </div>
            <div>
              <dt className="font-medium">Services to release</dt>
              <dd>{impact.services.join(', ') || 'None'}</dd>
            </div>
          </dl>
          <input type="hidden" name="withdrawalToken" value={impact.token} />
          <label className="flex min-h-11 items-start gap-2">
            <input
              name="confirmed"
              type="checkbox"
              value="yes"
              required
              disabled={disabled}
              className="mt-1"
            />
            {confirmation}
          </label>
        </>
      ) : (
        <p role="status">Checking affected records…</p>
      )}
      <div className="flex flex-wrap gap-3">
        {program && (
          <Button
            type="button"
            size="touch"
            variant="outline"
            disabled={disabled}
            onClick={onCancel}
          >
            Cancel withdrawal
          </Button>
        )}
        <Button
          type="submit"
          size="touch"
          variant="destructive"
          className="h-auto min-h-11 max-w-full py-2 whitespace-normal"
          disabled={!impact || disabled}
        >
          {disabled ? 'Processing…' : label}
        </Button>
      </div>
    </fieldset>
  );
}
