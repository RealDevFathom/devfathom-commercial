'use client';
import { useActionState, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select-field';
import { StatusPill } from '@/components/ui/status-pill';
import type { TeachingClass } from '@/lib/university/teaching';
import { performOfficeAction, type OfficeResult } from '../../actions';

const initial: OfficeResult = { ok: false, message: '' };
const options = ['Present', 'Absent', 'Late', 'Excused'];

function Feedback({ state }: { state: OfficeResult }) {
  return (
    <p role="status" className={state.ok ? 'text-sm text-success' : 'text-sm text-destructive'}>
      {state.message}
    </p>
  );
}

type Row = TeachingClass['rows'][number];
type RegisterProps = {
  section: TeachingClass['current'];
  assessments: TeachingClass['assessments'];
};
function Student({ row }: { row: Row }) {
  return (
    <span className="grid min-w-0 gap-1 break-words">
      <strong className="font-semibold text-text-strong">{row.full_name}</strong>
      <span className="font-mono text-xs text-text-muted">{row.roll_number}</span>
    </span>
  );
}

export function AssessmentForm({ section, assessments }: RegisterProps) {
  const [state, action, pending] = useActionState(
    performOfficeAction.bind(null, 'academics', 'add-assessment'),
    initial
  );
  const weight = assessments.reduce((n, a) => n + a.weight, 0);
  return (
    <div className="mb-5 grid gap-3">
      <p className="text-sm text-text-muted">
        Assessments account for <strong className="font-mono text-text-strong">{weight}%</strong> of
        the final grade. The total must reach 100% before submission.
      </p>
      {assessments.length === 0 && (
        <p className="text-sm">
          {section.closed
            ? 'No assessments were set for this section.'
            : 'Add your first assessment to open the score register.'}
        </p>
      )}
      {weight < 100 && !section.closed && (
        <form action={action} className="flex flex-wrap items-end gap-3">
          <input type="hidden" name="sectionId" value={section.id} />
          <label className="grid gap-1 text-sm">
            Assessment name
            <Input className="min-h-11" name="label" maxLength={100} required />
          </label>
          <label className="grid gap-1 text-sm">
            Weight (%)
            <Input
              className="min-h-11 max-w-32"
              name="weight"
              type="number"
              min={1}
              max={100 - weight}
              required
            />
          </label>
          <label className="grid gap-1 text-sm">
            Maximum points
            <Input
              className="min-h-11 max-w-32"
              type="number"
              name="maximum"
              min={1}
              max={10000}
              required
            />
          </label>
          <Button size="touch" type="submit" disabled={pending}>
            {pending ? 'Adding…' : 'Add assessment'}
          </Button>
        </form>
      )}
      <Feedback state={state} />
    </div>
  );
}

// The section picker and roster links live outside the register form, and a
// Next.js link or a same-document Back will not trigger beforeunload.
function useRegisterGuard(
  dirty: boolean,
  pending: boolean,
  setEdits: (edits: Record<string, string>) => void
) {
  useEffect(() => {
    if (!dirty) return;
    const current = new URL(location.href);
    const state = history.state;
    const navigation = (
      window as Window & { navigation?: EventTarget & { currentEntry?: { index: number } } }
    ).navigation;
    const index = navigation?.currentEntry?.index;
    let leaving = false;
    let restoring = false;
    function confirmLeave() {
      if (leaving) return true;
      if (pending || !window.confirm('Discard unsaved register edits? Cancel to stay and save.'))
        return false;
      leaving = true;
      setEdits({});
      return true;
    }
    function samePage(url: URL) {
      return (
        url.origin === current.origin &&
        url.pathname === current.pathname &&
        url.search === current.search
      );
    }
    function guardNavigation(event: Event) {
      const target = event.target;
      if (!(target instanceof Element) || event.defaultPrevented) return;
      if (event instanceof MouseEvent) {
        const link = target.closest('a[href]');
        if (
          !(link instanceof HTMLAnchorElement) ||
          (link.target && link.target !== '_self') ||
          link.hasAttribute('download') ||
          event.button ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey ||
          samePage(new URL(link.href))
        )
          return;
      } else if (!(target instanceof HTMLFormElement) || target.getAttribute('method') !== 'get') {
        return;
      }
      if (!confirmLeave()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (target instanceof HTMLFormElement && target.querySelector('select')) target.reset();
      }
    }
    function guardHistory(event: Event) {
      // Prefer cancelling the traversal before the URL or router state changes.
      // Some browsers only expose popstate, or make the traversal non-cancelable.
      const { navigationType, destination } = event as Event & {
        navigationType: string;
        destination: { sameDocument: boolean; url: string };
      };
      if (
        event.cancelable &&
        navigationType === 'traverse' &&
        destination.sameDocument &&
        !samePage(new URL(destination.url)) &&
        !confirmLeave()
      )
        event.preventDefault();
    }
    function guardTraversal(event: PopStateEvent) {
      // The router never left this register. Replaying the compensating
      // traversal in Next would remount the sheet and erase the retained edits.
      if (restoring && samePage(new URL(location.href))) {
        restoring = false;
        event.stopImmediatePropagation();
        return;
      }
      if (samePage(new URL(location.href)) || confirmLeave()) return;
      // Back/Forward already changed the URL. Restore the previous entry before
      // the router replaces this sheet. Older browsers don't expose its index.
      event.stopImmediatePropagation();
      const destination = navigation?.currentEntry?.index;
      if (index != null && destination != null && destination !== index) {
        restoring = true;
        history.go(index - destination);
      } else history.pushState(state, '', current);
    }
    function guardUnload(event: BeforeUnloadEvent) {
      if (leaving) return;
      event.preventDefault();
      event.returnValue = true;
    }
    document.addEventListener('click', guardNavigation, true);
    document.addEventListener('submit', guardNavigation, true);
    navigation?.addEventListener('navigate', guardHistory);
    window.addEventListener('popstate', guardTraversal, true);
    window.addEventListener('beforeunload', guardUnload);
    return () => {
      document.removeEventListener('click', guardNavigation, true);
      document.removeEventListener('submit', guardNavigation, true);
      navigation?.removeEventListener('navigate', guardHistory);
      window.removeEventListener('popstate', guardTraversal, true);
      window.removeEventListener('beforeunload', guardUnload);
    };
  }, [dirty, pending, setEdits]);
}

export function Sheet({
  section,
  rows,
  attendance,
  assessments,
  meeting,
}: RegisterProps & Pick<TeachingClass, 'rows' | 'meeting'> & { attendance: boolean }) {
  const [assessmentId, choose] = useState(assessments[0]?.id ?? '');
  const assessment = assessments.find((a) => a.id === assessmentId) ?? assessments[0];
  const [edits, setEdits] = useState<Record<string, string>>({});
  const prior = (r: Row) =>
    attendance
      ? (r.attendance ?? '')
      : String(r.breakdown?.find((b) => b.assessment === assessment?.label)?.score ?? '');
  const entries = rows
    .filter((r) => edits[r.id] !== undefined && edits[r.id] !== prior(r))
    .map((r) => ({ id: r.id, previous: prior(r), value: edits[r.id] }));
  const dirty = entries.length > 0;
  const clearedScore = !attendance && entries.some((entry) => entry.value === '');
  const target = attendance
    ? { kind: 'attendance', classDate: meeting?.day, startMinute: String(meeting?.start) }
    : { kind: 'scores', assessmentId: assessment?.id };
  const [state, save, pending] = useActionState(async (previous: OfficeResult, form: FormData) => {
    const result = await performOfficeAction('academics', 'save-sheet', previous, form);
    if (result.ok) setEdits({});
    return result.ok ? { ...result, message: 'Register saved.' } : result;
  }, initial);
  useRegisterGuard(dirty, pending, setEdits);
  if (attendance ? !meeting : !assessment) return null;
  return (
    <>
      {!attendance && (
        <div className="mb-4 grid max-w-md gap-1 text-sm">
          <label htmlFor="assessment-picker">Assessment</label>
          <SelectField
            id="assessment-picker"
            className="min-h-11 w-full"
            wrapLabels
            disabled={pending || dirty}
            value={assessment.id}
            onChange={(e) => {
              choose(e.target.value);
              setEdits({});
            }}
          >
            {assessments.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label} · {a.maximum} points · {a.weight}%
              </option>
            ))}
          </SelectField>
        </div>
      )}
      <form action={save} className="grid min-w-0 gap-3 text-sm">
        <input
          type="hidden"
          name="sheet"
          value={JSON.stringify({ sectionId: section.id, target, entries })}
        />
        <ul className="divide-y divide-border-subtle">
          {rows.map((r) => {
            const value = edits[r.id] ?? prior(r);
            const disabled = section.closed || pending;
            const label = r.full_name + ' · ' + r.roll_number;
            return (
              <li
                key={r.id}
                className="grid min-w-0 gap-3 py-3 sm:grid-cols-[minmax(0,1fr)_12rem] sm:items-center"
              >
                <Student row={r} />
                {attendance ? (
                  <SelectField
                    aria-label={'Attendance for ' + label}
                    className="min-h-11 w-full"
                    disabled={disabled}
                    value={value}
                    onChange={(e) => setEdits({ ...edits, [r.id]: e.target.value })}
                  >
                    <option value="" disabled>
                      Unmarked
                    </option>
                    {options.map((s) => (
                      <option key={s} value={s.toUpperCase()}>
                        {s}
                      </option>
                    ))}
                  </SelectField>
                ) : (
                  <div className="flex items-center gap-2 font-mono tabular-nums">
                    <Input
                      type="number"
                      min={0}
                      max={assessment.maximum}
                      disabled={
                        disabled || r.grade_status === 'PUBLISHED' || r.grade_status === 'DRAFT'
                      }
                      className="min-h-11"
                      aria-label={'Points for ' + label}
                      aria-invalid={value === '' && prior(r) !== ''}
                      aria-describedby={value === '' && prior(r) !== '' ? 'blank-score' : undefined}
                      value={value}
                      onChange={(e) => setEdits({ ...edits, [r.id]: e.target.value })}
                    />
                    / {assessment.maximum}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {clearedScore && (
          <p id="blank-score" role="alert" className="text-destructive">
            A saved score cannot be blank. Enter a number, including zero, or discard edits.
          </p>
        )}
        {!section.closed && (
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" size="touch" disabled={pending || !dirty || clearedScore}>
              {pending ? 'Saving…' : attendance ? 'Save attendance' : 'Save scores'}
            </Button>
            {dirty && (
              <Button
                type="button"
                variant="outline"
                size="touch"
                disabled={pending}
                onClick={() => {
                  if (window.confirm('Discard unsaved register edits?')) setEdits({});
                }}
              >
                Discard edits
              </Button>
            )}
            {dirty && !pending && <span role="status">Unsaved edits · {entries.length}</span>}
            {dirty !== state.ok && <Feedback state={state} />}
          </div>
        )}
      </form>
    </>
  );
}

function ReturnGrade({ row }: { row: Row }) {
  const [state, action, pending] = useActionState(
    performOfficeAction.bind(null, 'academics', 'return-grade'),
    initial
  );
  return (
    <details className="min-w-0">
      <summary className="min-h-11 cursor-pointer py-3 font-semibold underline focus-visible:ring-2 focus-visible:ring-ring">
        Request correction
      </summary>
      <form action={action} className="grid gap-2">
        <input type="hidden" name="gradeId" value={row.grade_id ?? ''} />
        <label className="grid min-w-0 gap-1">
          Reason
          <Input name="reason" className="min-h-11" maxLength={1200} required />
        </label>
        <Button type="submit" size="touch" variant="outline" disabled={pending}>
          {pending ? 'Returning…' : 'Return grade'}
        </Button>
        <Feedback state={state} />
      </form>
    </details>
  );
}

function Grade({ row }: { row: Row }) {
  const publish = row.can_publish;
  const [state, action, pending] = useActionState(
    performOfficeAction.bind(null, 'academics', publish ? 'publish-grade' : 'submit-gradebook'),
    initial
  );
  const returned = row.grade_status === 'RETURNED';
  const mark = returned ? row.mark : (row.grade_mark ?? row.mark);
  return (
    <li className="grid min-w-0 gap-3 py-4 md:grid-cols-[1fr_2fr_10rem] md:items-start">
      <Student row={row} />
      <div className="grid min-w-0 gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="font-mono text-text-strong">
            {mark == null ? '—' : mark + ' / 100'}
          </strong>
          <StatusPill
            tone={row.grade_status === 'PUBLISHED' ? 'success' : undefined}
            status={row.grade_status ?? (row.mark == null ? 'Incomplete' : 'Ready')}
          />
        </div>
        {row.breakdown?.map((b) => (
          <span className="break-words text-text-muted" key={b.assessment}>
            {b.assessment} · {b.score ?? '—'} / {b.maximum} · {b.weight}%
          </span>
        ))}
        {row.mark != null && mark !== row.mark && <p>Original weighted mark {row.mark} / 100</p>}
        {row.last_return && (
          <p className="break-words">
            Last return · {row.last_return.mark}/100 · {row.last_return.reason}
          </p>
        )}
        {returned && !row.breakdown && <p>Correct and resubmit the mark from Academic records.</p>}
      </div>
      {(publish || ((!row.grade_id || returned) && row.mark != null)) && (
        <div className="grid gap-2">
          <form action={action} className="grid gap-2">
            <input
              type="hidden"
              name={publish ? 'gradeId' : 'enrollmentId'}
              value={publish ? (row.grade_id ?? '') : row.id}
            />
            <Button
              type="submit"
              variant="outline"
              size="touch"
              disabled={pending}
              aria-label={(publish ? 'Publish grade for ' : 'Submit grade for ') + row.full_name}
            >
              {pending
                ? 'Saving…'
                : publish
                  ? 'Approve & publish'
                  : returned
                    ? 'Resubmit grade'
                    : 'Submit grade'}
            </Button>
            <Feedback state={state} />
          </form>
          {publish && row.grade_revision === 1 && <ReturnGrade row={row} />}
        </div>
      )}
    </li>
  );
}

export function Gradebook({ rows }: Pick<TeachingClass, 'rows'>) {
  return (
    <div className="grid gap-3 text-sm">
      <p className="text-text-muted">
        Each score is scaled by its weight. The final sum is rounded once. Submission locks scores
        for independent review and publication.
      </p>
      <ul className="divide-y divide-border-subtle">
        {rows.map((row) => (
          <Grade key={row.id} row={row} />
        ))}
      </ul>
    </div>
  );
}
