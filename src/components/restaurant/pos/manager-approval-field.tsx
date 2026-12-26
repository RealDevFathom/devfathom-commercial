import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/** The terminal sends both approval methods through the manager's PIN credential. */
export function ManagerApprovalField({
  id,
  value,
  onChange,
  disabled,
  required,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  required?: boolean;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>Manager PIN or authenticator code</Label>
      <Input
        id={id}
        type="password"
        inputMode="numeric"
        autoComplete="off"
        aria-describedby={id + '-help'}
        pattern="[0-9]{4,8}"
        minLength={4}
        maxLength={8}
        required={required}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(event.target.value.replace(/\D/g, ''))}
        className="h-11"
      />
      <p id={id + '-help'} className="text-sm text-text-muted">
        Managers with a linked web login use the current 6-digit code from their authenticator app.
        Use the manager’s PIN if they have no web login or your organization has turned off
        authenticator approvals.
      </p>
    </div>
  );
}
