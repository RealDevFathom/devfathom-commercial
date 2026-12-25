'use client';

import { useId } from 'react';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select-field';
import { invoiceBillingFields } from '@/lib/finance/invoice-billing';

type Billing = { billingName: string; billingEmail: string };

export function validBillingEmail(value: string) {
  return !value.trim() || invoiceBillingFields.shape.billingEmail.safeParse(value).success;
}

export function BillingFields({
  value,
  onChange,
}: {
  value: Billing;
  onChange: (value: Billing) => void;
}) {
  const id = useId();
  const emailError = !validBillingEmail(value.billingEmail);
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div>
        <label htmlFor={`${id}-name`} className="mb-1 block text-xs font-medium text-foreground">
          Billing name *
        </label>
        <Input
          id={`${id}-name`}
          className="h-11 rounded-control"
          required
          maxLength={200}
          value={value.billingName}
          onChange={(event) => onChange({ ...value, billingName: event.target.value })}
        />
      </div>
      <div>
        <label htmlFor={`${id}-email`} className="mb-1 block text-xs font-medium text-foreground">
          Billing email (optional)
        </label>
        <Input
          id={`${id}-email`}
          className="h-11 rounded-control"
          type="email"
          maxLength={254}
          value={value.billingEmail}
          onChange={(event) => onChange({ ...value, billingEmail: event.target.value })}
          aria-invalid={emailError}
          aria-describedby={emailError ? `${id}-email-error` : undefined}
        />
        {emailError && (
          <p id={`${id}-email-error`} className="mt-1 text-xs text-destructive">
            Enter a valid email address or leave it blank.
          </p>
        )}
      </div>
    </div>
  );
}

export type BillingCurrency = 'USD' | 'PKR';

export function CurrencyField({
  value,
  onChange,
}: {
  value: BillingCurrency;
  onChange: (value: BillingCurrency) => void;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-foreground">
        Currency
      </label>
      <SelectField
        id={id}
        className="h-11 w-full rounded-control"
        value={value}
        onChange={(e) => onChange(e.target.value === 'PKR' ? 'PKR' : 'USD')}
      >
        <option value="USD">USD</option>
        <option value="PKR">PKR</option>
      </SelectField>
    </div>
  );
}
