'use client';
import { startTransition, useActionState, useEffect, useState, type ChangeEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { SelectField } from '@/components/ui/select-field';
import type { UniversityField } from '@/lib/university/office-types';
import { recordSource } from '@/lib/university/record-fields';
import { fieldLabel, optionLabel } from '@/lib/university/presentation';
import { ActionResult } from './action-result';
import { WithdrawalReview } from './withdrawal-review';
import { RecordPicker } from './record-picker';
import { performOfficeAction, type OfficeResult } from '../actions';

export function OperationForm({
  officeKey,
  actionKey,
  label,
  fields,
  confirmation,
  selection,
  stale,
  open,
}: {
  officeKey: string;
  actionKey: string;
  label: string;
  fields: readonly UniversityField[];
  confirmation?: string;
  selection?: Record<string, string>;
  stale?: boolean;
  open?: boolean;
}) {
  const [values, setValues] = useState<Record<string, string>>(selection ?? {});
  const [fileError, setFileError] = useState('');
  const [revision, setRevision] = useState(0);
  const [review, setReview] = useState(0);
  const [edited, setEdited] = useState(false);
  const withdrawal = officeKey === 'academics' && actionKey === 'withdraw-program';
  const bankImport = officeKey === 'finance' && actionKey === 'statement';
  function reset() {
    setValues({});
    setFileError('');
    setRevision((v) => v + 1);
  }
  const [state, submit, pending] = useActionState(
    async (_previous: OfficeResult, form: FormData) => {
      const preview = bankImport && !form.has('previewToken');
      const result = await performOfficeAction(
        officeKey,
        preview ? 'preview-statement' : actionKey,
        { ok: true, message: '' },
        form
      );
      if (result.ok && !preview) reset();
      if (withdrawal && !result.ok) setReview((v) => v + 1);
      setEdited(false);
      return preview && result.ok
        ? { ...result, message: 'Preview complete. Review the rows before importing.' }
        : result;
    },
    { ok: true, message: '' }
  );
  const errorField = !edited && !state.ok ? state.field : undefined;
  const token = !edited && state.ok ? state.previewToken : undefined;
  useEffect(() => {
    if (!state.message || edited || pending) return;
    const id = actionKey + '-' + (state.field ?? 'message');
    const trigger = document.querySelector<HTMLElement>(`[data-native-control="${id}"]`);
    (trigger ?? document.getElementById(id))?.focus();
  }, [actionKey, state, edited, pending]);

  const result = !edited && <ActionResult state={state} actionKey={actionKey} />;
  if (stale) {
    // Preserve the committed result when revalidation removes a filtered row.
    // A stale URL on its own must never render an editable operation.
    return (
      <div className="grid min-w-0 grid-cols-1 gap-3" id={'operation-' + actionKey}>
        {state.message ? (
          result
        ) : (
          <p role="status">
            {pending
              ? 'Processing…'
              : 'The selected record changed or moved. Select it again before taking action.'}
          </p>
        )}
      </div>
    );
  }
  function changeField(
    event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>
  ) {
    const { name, value } = event.currentTarget;
    setEdited(true);
    if (name === 'lines') setFileError('');
    setValues((previous) => ({
      ...previous,
      ...(name === 'scope' ? { target: '' } : {}),
      [name]: value,
    }));
  }
  return (
    <details
      open={open}
      id={'operation-' + actionKey}
      className="min-w-0 wrap-anywhere rounded-md border border-border-subtle bg-card p-4"
    >
      <summary className="min-h-11 cursor-pointer py-2 font-medium text-text-strong">
        {label}
      </summary>
      <form
        method="post"
        key={revision}
        onSubmit={(event) => {
          // React resets uncontrolled form bridges even when a server action
          // returns validation errors. Only reset a committed operation.
          event.preventDefault();
          if (pending) return;
          const data = new FormData(event.currentTarget);
          startTransition(() => submit(data));
        }}
        className="mt-4 grid min-w-0 max-w-3xl grid-cols-1 gap-4"
      >
        {bankImport && token && <input type="hidden" name="previewToken" value={token} />}
        {fields.map((field) => {
          if (
            officeKey === 'imports' &&
            actionKey !== 'stage' &&
            ['sourceSystem', 'evidence'].includes(field.name)
          )
            return null;
          const id = `${actionKey}-${field.name}`;
          if (
            officeKey === 'retention' &&
            field.name === 'target' &&
            (!values.scope || values.scope === 'INSTITUTION')
          )
            return null;
          const source = recordSource(officeKey, actionKey, field.name, values.scope);
          const label = fieldLabel(field.label);
          const invalid = field.name === errorField;
          const common = {
            'aria-invalid': invalid || undefined,
            'aria-describedby': invalid ? id + '-error' : undefined,
            className: 'min-h-11 min-w-0 w-full max-w-full',
            id,
            name: field.name,
            required: !!field.required,
            value: values[field.name] ?? '',
            onChange: changeField,
            disabled: pending,
          };
          return (
            <div key={field.name} className="grid min-w-0 grid-cols-1 gap-1">
              <label htmlFor={id} className="text-sm font-medium">
                {label}
              </label>
              {officeKey === 'finance' && field.name === 'lines' && (
                <>
                  <label className="grid min-w-0 grid-cols-1 gap-1 text-sm">
                    Load a CSV file
                    <Input
                      type="file"
                      className="min-h-11 max-w-full file:h-8"
                      aria-invalid={!!fileError || undefined}
                      aria-describedby={fileError ? id + '-file-error' : undefined}
                      accept=".csv,text/csv"
                      disabled={pending}
                      onChange={async (e) => {
                        const file = e.currentTarget.files?.[0];
                        if (!file) return;
                        setEdited(true);
                        setValues((prev) => ({ ...prev, lines: '' }));
                        if (file.size > 250000) {
                          setFileError('Choose a file up to 250 KB.');
                          return;
                        }
                        try {
                          const lines = await file.text();
                          setFileError('');
                          setValues((prev) => ({ ...prev, lines }));
                        } catch {
                          setFileError('Could not read the file. Select it again.');
                        }
                      }}
                    />
                  </label>
                  {fileError && (
                    <p id={id + '-file-error'} role="alert" className="text-sm text-destructive">
                      {fileError}
                    </p>
                  )}
                </>
              )}
              {source && selection?.[field.name] && values[field.name] === selection[field.name] ? (
                <>
                  <input type="hidden" name={field.name} value={values[field.name]} />
                  <Button
                    id={id}
                    type="button"
                    variant="outline"
                    size="touch"
                    disabled={pending}
                    className="h-auto min-h-11 whitespace-normal"
                    onClick={() => {
                      setEdited(true);
                      setValues((prev) => ({ ...prev, [field.name]: '' }));
                    }}
                  >
                    Selected record · change
                  </Button>
                </>
              ) : source ? (
                <RecordPicker
                  key={source + revision}
                  id={id}
                  name={field.name}
                  label={label}
                  office={officeKey}
                  action={actionKey}
                  scope={values.scope}
                  value={values[field.name] ?? ''}
                  required={!!field.required}
                  disabled={pending}
                  errorId={common['aria-describedby']}
                  onChange={(value) => {
                    setEdited(true);
                    setValues((prev) => ({ ...prev, [field.name]: value }));
                  }}
                />
              ) : field.options ? (
                <SelectField
                  {...common}
                  wrapLabels
                  className="h-auto min-h-11 w-full min-w-0 max-w-full py-2"
                >
                  <option value="">Choose an option</option>
                  {field.options.map((option) => (
                    <option key={option} value={option}>
                      {optionLabel(option)}
                    </option>
                  ))}
                </SelectField>
              ) : field.type === 'textarea' ? (
                <Textarea {...common} rows={4} />
              ) : (
                <Input
                  {...common}
                  type={field.type ?? 'text'}
                  step={field.type === 'number' ? 'any' : undefined}
                />
              )}
              {invalid && (
                <p id={id + '-error'} className="text-sm text-destructive" role="alert">
                  {state.message}
                </p>
              )}
            </div>
          );
        })}
        {withdrawal && confirmation ? (
          <WithdrawalReview
            key={review + ':' + (values.studentProgramId ?? '')}
            label={label}
            program={values.studentProgramId ?? ''}
            confirmation={confirmation}
            disabled={pending}
            onCancel={() => {
              reset();
              setEdited(true);
              document.getElementById(actionKey + '-studentProgramId')?.focus();
            }}
          />
        ) : (
          confirmation && (
            <label className="flex min-h-11 items-start gap-2 text-sm">
              <input
                name="confirmed"
                type="checkbox"
                value="yes"
                required
                disabled={pending}
                className="mt-1"
              />
              {confirmation}
            </label>
          )
        )}
        {!withdrawal && (
          <Button
            type="submit"
            size="touch"
            variant={confirmation ? 'destructive' : 'default'}
            disabled={pending || !!fileError}
            className="h-auto min-h-11 w-fit max-w-full py-2 whitespace-normal wrap-anywhere"
          >
            {pending ? 'Processing…' : bankImport && !token ? 'Preview bank statement' : label}
          </Button>
        )}
        {result}
      </form>
    </details>
  );
}
