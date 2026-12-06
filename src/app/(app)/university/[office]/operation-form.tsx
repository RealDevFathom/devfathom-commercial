'use client';
import { useActionState, useState, type ChangeEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { SelectField } from '@/components/ui/select-field';
import type { UniversityField } from '@/lib/university/office-types';
import { recordSource } from '@/lib/university/record-fields';
import { fieldLabel, optionLabel } from '@/lib/university/presentation';
import { RecordPicker } from './record-picker';
import { performOfficeAction, type OfficeResult } from '../actions';

export function OperationForm({
  officeKey,
  actionKey,
  label,
  fields,
  confirmation,
}: {
  officeKey: string;
  actionKey: string;
  label: string;
  fields: readonly UniversityField[];
  confirmation?: string;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [revision, setRevision] = useState(0);
  const [state, submit, pending] = useActionState(
    async (previous: OfficeResult, form: FormData) => {
      const result = await performOfficeAction(officeKey, actionKey, previous, form);
      if (result.ok) {
        setValues({});
        setRevision((v) => v + 1);
      }
      return result;
    },
    { ok: true, message: '' }
  );
  function changeField(
    event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>
  ) {
    const { name, value } = event.currentTarget;
    setValues((previous) => ({
      ...previous,
      ...(name === 'scope' ? { target: '' } : {}),
      [name]: value,
    }));
  }
  return (
    <details className="rounded-md border border-border-subtle bg-card p-4">
      <summary className="cursor-pointer font-medium text-text-strong">{label}</summary>
      <form action={submit} className="mt-4 grid max-w-3xl gap-4">
        {fields.map((field) => {
          const id = `${actionKey}-${field.name}`;
          if (
            officeKey === 'retention' &&
            field.name === 'target' &&
            (!values.scope || values.scope === 'INSTITUTION')
          )
            return null;
          const source = recordSource(officeKey, actionKey, field.name, values.scope);
          const label = fieldLabel(field.label);
          const common = {
            id,
            name: field.name,
            required: !!field.required,
            value: values[field.name] ?? '',
            onChange: changeField,
            disabled: pending,
          };
          return (
            <div key={field.name} className="grid gap-1">
              <label htmlFor={id} className="text-sm font-medium">
                {label}
              </label>
              {source ? (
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
                  onChange={(value) => setValues((prev) => ({ ...prev, [field.name]: value }))}
                />
              ) : field.options ? (
                <SelectField {...common}>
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
            </div>
          );
        })}
        {confirmation && (
          <label className="flex items-start gap-2 text-sm">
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
        )}
        <Button
          type="submit"
          variant={confirmation ? 'destructive' : 'default'}
          disabled={pending}
          className="w-fit"
        >
          {pending ? 'Processing…' : label}
        </Button>
        {state.message && <p role={state.ok ? 'status' : 'alert'}>{state.message}</p>}
        {state.download && (
          <Button
            type="button"
            variant="outline"
            className="w-fit"
            onClick={() => {
              const file = state.download;
              if (!file) return;
              const url = URL.createObjectURL(new Blob([file.content], { type: file.mimeType }));
              const link = document.createElement('a');
              link.href = url;
              link.download = file.name;
              link.click();
              window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            }}
          >
            Download {state.download.name}
          </Button>
        )}
        {!!state.result?.length && (
          <dl className="grid gap-2 rounded-md bg-surface-sunken p-3 text-sm">
            {state.result.map((entry, index) => (
              <div key={index}>
                <dt className="font-medium">{entry.label}</dt>
                <dd className="break-words">{entry.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </form>
    </details>
  );
}
