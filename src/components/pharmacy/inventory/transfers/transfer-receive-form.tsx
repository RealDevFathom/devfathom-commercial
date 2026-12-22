import { OWN_APPROVAL_INPUT, type OwnApprovalKind } from '@/lib/approval-secret-input';
import { SelectField as StudioSelect } from '@/components/ui/select-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

import { TransferActionForm, type TransferStepAction } from './transfer-action-form';
import { transferReference, type TransferBoardRow } from './transfer-presentation';
import { batchPhrase } from '@/lib/pharmacy/unrecorded-batch';

export type Witness = { id: string; name: string | null; title: string | null };

export const selectClass =
  'mt-1 min-h-11 w-full rounded-[var(--radius-sm)] border border-border-default bg-surface-raised px-3 text-sm text-text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

/**
 * The closing receipt. Each open line is pre-filled with what is outstanding;
 * lowering a count turns the difference into a witnessed variance write-off, so
 * the evidence fields only matter when something arrived short.
 */
export function TransferReceiveForm({
  transfer,
  branchId,
  witnesses,
  action,
  approvalKind,
}: {
  transfer: TransferBoardRow;
  branchId: string;
  witnesses: ReadonlyArray<Witness>;
  action: TransferStepAction;
  approvalKind: OwnApprovalKind;
}) {
  const approval = OWN_APPROVAL_INPUT[approvalKind];
  const secret = approvalKind === 'CODE' ? approval.secret : 'PIN';
  const reference = transferReference(transfer.id);
  const open = transfer.lines.filter((line) => line.receivedUnits < line.quantityUnits);

  return (
    <TransferActionForm
      action={action}
      className="mt-4 grid gap-3 border-t border-border-subtle pt-4 md:grid-cols-3"
      label={`Receive ${reference}`}
    >
      <input name="action" type="hidden" value="receive" />
      <input name="branchId" type="hidden" value={branchId} />
      <input name="transferId" type="hidden" value={transfer.id} />
      {open.map((line) => (
        <label className="text-sm" key={line.id}>
          Received units — {line.medicineName} · {batchPhrase(line.batchNumber, 'batch')}
          <Input
            className="mt-1"
            defaultValue={line.quantityUnits - line.receivedUnits}
            inputMode="numeric"
            max={line.quantityUnits - line.receivedUnits}
            min={0}
            name={`received:${line.id}`}
            required
            type="number"
          />
          <span className="mt-1 block text-xs text-text-muted">
            {line.quantityUnits - line.receivedUnits} outstanding
          </span>
        </label>
      ))}
      <fieldset className="grid gap-3 rounded-[var(--radius-sm)] bg-surface-sunken p-3 md:col-span-3 md:grid-cols-3">
        <legend className="px-1 text-xs text-text-muted">
          Shortfall evidence — required only when a line arrived short
        </legend>
        <label className="text-sm md:col-span-3">
          Variance reason
          <Input className="mt-1" maxLength={500} name="varianceReason" />
        </label>
        <label className="text-sm">
          Witness
          <StudioSelect className={selectClass} defaultValue="" name="witnessId">
            <option value="">No shortfall</option>
            {witnesses.map((witness) => (
              <option key={witness.id} value={witness.id}>
                {witness.name ?? 'Unnamed colleague'}
                {witness.title ? ` · ${witness.title}` : ''}
              </option>
            ))}
          </StudioSelect>
        </label>
        <label className="text-sm">
          Witness {secret}
          <Input
            autoComplete="off"
            className="mt-1"
            inputMode="numeric"
            maxLength={approval.maxLength}
            name="witnessPin"
            pattern={approval.pattern}
            type="password"
          />
          <span className="mt-1 block text-xs text-text-muted">
            {approvalKind === 'CODE'
              ? 'The witness enters the current 6-digit code from their authenticator app.'
              : 'The witness enters their own PIN.'}{' '}
            Only eligible colleagues assigned to this branch are listed.
          </span>
        </label>
        <label className="text-sm">
          Evidence reference
          <Input
            className="mt-1"
            maxLength={200}
            name="evidenceRef"
            placeholder="Driver note, seal number or photo reference"
          />
        </label>
      </fieldset>
      <Button className="md:col-span-3" type="submit">
        Receive {reference}
      </Button>
    </TransferActionForm>
  );
}
