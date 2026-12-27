'use client';

import { useId, useState } from 'react';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  MAX_PRESCRIPTION_REASON_LENGTH,
  validPrescriptionReason,
} from '@/lib/pharmacy/order-prescription';

export function MissingPrescriptionReason({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const id = useId();
  const [touched, setTouched] = useState(false);
  const invalid = touched && !validPrescriptionReason(value);
  return (
    <div className="space-y-2">
      <Label htmlFor={id} className="leading-snug">
        Reason for accepting without a prescription (required)
      </Label>
      <Textarea
        id={id}
        required
        disabled={disabled}
        className="rounded-control! bg-surface-raised"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onBlur={() => setTouched(true)}
        maxLength={MAX_PRESCRIPTION_REASON_LENGTH}
        aria-invalid={invalid}
        aria-describedby={id + '-hint'}
        rows={2}
      />
      <p
        id={id + '-hint'}
        className={invalid ? 'text-sm text-destructive' : 'text-sm text-text-muted'}
        aria-live="polite"
      >
        {invalid
          ? 'Enter a reason before accepting this order.'
          : 'No prescription is attached. Keep patient details out of the reason.'}
      </p>
    </div>
  );
}
