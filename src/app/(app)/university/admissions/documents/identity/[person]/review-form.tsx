'use client';
import { useActionState, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { SelectField } from '@/components/ui/select-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { reviewIdentity, type EvidenceState } from './actions';
export function ReviewForm({ person, admin }: { person: string; admin: boolean }) {
  const router = useRouter();
  const [reason, setReason] = useState('');
  const [state, submit, pending] = useActionState<EvidenceState, FormData>(
    async (previous, data) => {
      // Do not post decrypted identity numbers back as previous form state.
      const result = await reviewIdentity(person, { message: '' }, data);
      const update = result.updatedDocument;
      if (update && previous.review) {
        return {
          message: result.message,
          review: {
            ...previous.review,
            documents: previous.review.documents.map((file) =>
              file.id === update.id ? { ...file, decision: update.decision } : file
            ),
          },
        };
      }
      if (!result.review) router.refresh();
      return result;
    },
    { message: '' }
  );
  return (
    <form action={submit} className="grid min-w-0 max-w-xl gap-3">
      <label>
        Review reason or evidence reference
        <Input
          name="reason"
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
          className="min-h-11"
          maxLength={500}
          required
        />
      </label>
      {state.review ? (
        <>
          <p className="break-words">
            {state.review.fullName} · {state.review.kind} · <bdi>{state.review.number}</bdi>
          </p>
          <input type="hidden" name="reviewId" value={state.review.id} />
          {state.review.duplicate && (
            <p role="alert" className="text-warning">
              This identity matches a verified record.{' '}
              <Link
                className="underline"
                href={
                  '/university/admissions/documents/identity/' +
                  encodeURIComponent(state.review.duplicate)
                }
              >
                Inspect the existing record
              </Link>{' '}
              before requesting a correction. Keep both histories intact.
            </p>
          )}
          <label>
            Message to send if requesting a correction
            <SelectField
              name="feedback"
              defaultValue={state.review.duplicate ? 'DUPLICATE' : 'MISMATCH'}
            >
              <option value="MISMATCH">Correct the details to match your document</option>
              <option value="ILLEGIBLE">Upload a clearer copy</option>
              <option value="EXPIRED">Provide a current document</option>
              <option value="INCOMPLETE">Upload all required pages in one file</option>
              <option value="DUPLICATE">
                Contact admissions to reconcile your existing record
              </option>
            </SelectField>
          </label>
          {state.review.documents.length > 0 && (
            <fieldset className="grid min-w-0 gap-3 border-y border-border-subtle py-3">
              <legend>Latest supporting evidence</legend>
              <p className="text-sm">Download the selected file before recording its decision.</p>
              {state.review.documents.map((d, index) => (
                <div key={d.id} className="flex flex-wrap items-center gap-2">
                  <label className="flex min-h-11 items-center gap-2">
                    <input type="radio" name="document" defaultChecked={index === 0} value={d.id} />
                    {d.label} · {d.decision ?? 'Awaiting review'}
                  </label>
                  <a
                    download
                    className="break-all underline"
                    href={
                      '/university/admissions/documents/' +
                      encodeURIComponent(d.id) +
                      '?person=' +
                      encodeURIComponent(person)
                    }
                  >
                    {d.filename}
                  </a>
                </div>
              ))}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" name="action" value="verify-document" disabled={pending}>
                  Verify selected file
                </Button>
                <Button
                  type="submit"
                  name="action"
                  value="correct-document"
                  variant="outline"
                  disabled={pending}
                >
                  Request replacement
                </Button>
              </div>
            </fieldset>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              name="action"
              value="verify"
              disabled={pending || !!state.review.duplicate}
            >
              Verify identity
            </Button>
            <Button
              type="submit"
              name="action"
              value="correct"
              variant="outline"
              disabled={pending}
            >
              Request correction
            </Button>
          </div>
        </>
      ) : (
        <Button type="submit" name="action" value="open" disabled={pending}>
          Inspect identification
        </Button>
      )}
      {admin && (
        <details className="border-t border-border-subtle py-3">
          <summary>Link verified person to a staff account</summary>
          <label>
            Active staff email
            <Input name="email" className="min-h-11" type="email" maxLength={254} />
          </label>
          <Button type="submit" name="action" value="link" disabled={pending} variant="outline">
            Link staff account
          </Button>
        </details>
      )}
      <p role="status" aria-live="polite">
        {state.message}
      </p>
    </form>
  );
}
