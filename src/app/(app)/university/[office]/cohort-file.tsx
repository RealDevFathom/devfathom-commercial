'use client';

import { useState, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select-field';
import { SectionCard } from '@/components/ui/section-card';
import { splitCohort } from '@/lib/university/manifest';
import { fieldValue, columnLabel } from '@/lib/university/presentation';
import { performOfficeAction } from '../actions';

async function sha256(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('');
}

export function CohortFile({ operations }: { operations: string[] }) {
  const [source, setSource] = useState<
    (ReturnType<typeof splitCohort> & { digest: string }) | null
  >(null);
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const pause = useRef(false);
  async function preview(file?: File) {
    setSource(null);
    setProgress(0);
    setMessage('');
    if (!file) return;
    setBusy(true);
    try {
      if (file.size > 64000000) throw new Error('Select a JSON source file up to 64 MB.');
      const text = await file.text();
      const data = splitCohort(JSON.parse(text));
      setSource({ ...data, digest: await sha256(text) });
    } catch (e) {
      setMessage(
        e instanceof SyntaxError
          ? 'Check the JSON file format.'
          : e instanceof Error
            ? e.message
            : 'Could not read the source.'
      );
    } finally {
      setBusy(false);
    }
  }
  async function processFile(form: FormData) {
    if (!source || busy) return;
    const task = String(form.get('task'));
    setBusy(true);
    pause.current = false;
    setProgress(0);
    setMessage('');
    let index = 0;
    try {
      for (const chunk of source.chunks) {
        const manifest = JSON.stringify(chunk);
        const part = new FormData();
        const key = source.digest + '-' + (index + 1) + '-of-' + source.chunks.length;
        part.set('sourceSystem', String(form.get('sourceSystem')).trim());
        part.set('sourceBatch', key);
        part.set('revision', '1');
        part.set('batchId', 'file/' + key);
        part.set('digest', await sha256(manifest));
        part.set('evidence', String(form.get('evidence')).trim());
        if (task === 'stage') part.set('manifest', manifest);
        const result = await performOfficeAction('imports', task, { ok: true, message: '' }, part);
        if (!result.ok) {
          setMessage('Part ' + (index + 1) + ' · ' + result.message);
          return;
        }
        setProgress(++index);
        if (pause.current) {
          setMessage('Paused after the last saved part. Run again with the same file to resume.');
          return;
        }
      }
      setMessage('All parts reconciled for this step.');
    } catch {
      setMessage('Connection interrupted. Repeat this step with the same file to resume.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <SectionCard title="Import a cohort">
      <p className="mb-4 text-sm text-text-muted">
        Each officer selects the same JSON file and source system. Review the counts before signing.
        Each part saves separately. Repeating a completed part is safe.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void processFile(new FormData(e.currentTarget));
        }}
        className="grid gap-4"
      >
        <label className="grid gap-1 text-sm">
          Source manifest
          <Input
            disabled={busy}
            type="file"
            required
            accept=".json,application/json"
            onChange={(e) => void preview(e.currentTarget.files?.[0])}
          />
        </label>
        {source && (
          <>
            <p className="break-all font-mono text-xs">SHA-256 · {source.digest}</p>
            <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {Object.entries(source.controls).map(([k, v]) => (
                <div key={k}>
                  <dt className="eyebrow">{columnLabel(k)}</dt>
                  <dd className="tabular-nums">{fieldValue(k, v)}</dd>
                </div>
              ))}
            </dl>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="grid gap-1 text-sm">
                Source system
                <Input disabled={busy} required name="sourceSystem" maxLength={120} />
              </label>
              <label className="grid gap-1 text-sm">
                Signed report reference
                <Input disabled={busy} name="evidence" required maxLength={120} />
              </label>
            </div>
            <label className="grid gap-1 text-sm">
              Processing step
              <SelectField name="task" disabled={busy}>
                {Object.entries({
                  stage: 'Stage file',
                  validate: 'Sign academic controls',
                  finance: 'Sign financial controls',
                  finalize: 'Publish approved records',
                })
                  .filter(([key]) => operations.includes(key))
                  .map(([key, title]) => (
                    <option key={key} value={key}>
                      {title}
                    </option>
                  ))}
              </SelectField>
            </label>
            <label className="flex gap-2 text-sm">
              <input type="checkbox" name="confirm" disabled={busy} required />I checked the source,
              totals and selected step.
            </label>
            <p role="status">
              {progress} of {source.chunks.length} parts saved
            </p>
            {busy ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  pause.current = true;
                }}
              >
                Pause after this part
              </Button>
            ) : (
              <Button type="submit" className="w-fit">
                Process file
              </Button>
            )}
          </>
        )}
        {message && (
          <p role="status" className="text-sm">
            {message}
          </p>
        )}
      </form>
    </SectionCard>
  );
}
