import { type ComponentProps, type ReactNode } from 'react';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select-field';
import { explainFailure, stayMoney } from './stay-display';

export const fields = 'grid min-w-0 items-end gap-4 sm:grid-cols-2 xl:grid-cols-3';
export const line =
  'flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-border-subtle py-3 text-sm last:border-0';
export function Field({ label, ...props }: ComponentProps<typeof Input> & { label: string }) {
  return (
    <label className="grid min-w-0 gap-2 text-sm font-medium">
      {label}
      <Input required className="h-11 w-full min-w-0 rounded-control" {...props} />
    </label>
  );
}
export function Choice({
  label,
  children,
  ...props
}: ComponentProps<typeof SelectField> & { label: string; children: ReactNode }) {
  return (
    <label className="grid min-w-0 gap-2 text-sm font-medium">
      {label}
      <SelectField className="min-h-11 w-full" required {...props}>
        {children}
      </SelectField>
    </label>
  );
}
export function Outcome({
  mutation,
  message = 'Saved.',
}: {
  mutation: { isSuccess: boolean; error: Parameters<typeof explainFailure>[0] | null };
  message?: string;
}) {
  if (mutation.error)
    return (
      <p role="alert" className="mt-3 text-sm text-destructive">
        {explainFailure(mutation.error)}
      </p>
    );
  return mutation.isSuccess ? (
    <p className="mt-3 text-sm text-success" role="status">
      {message}
    </p>
  ) : null;
}
export function money(minor: bigint | number | string, currency: string) {
  const value = BigInt(minor);
  return value < BigInt(0) ? '−' + stayMoney(-value, currency) : stayMoney(value, currency);
}
export function amount(form: FormData, name = 'amount') {
  const [units, fraction = ''] = String(form.get(name)).split('.');
  return Number(units) * 100 + Number(fraction.padEnd(2, '0'));
}
export const moneyInput = {
  inputMode: 'decimal',
  pattern: '[0-9]{1,8}([.][0-9]{1,2})?',
  placeholder: '0.00',
} as const;
