'use client';

import { SelectField as StudioSelect } from '@/components/ui/select-field';

import Link from 'next/link';
import { useRef, useState } from 'react';
import { PendingLegalReviewNotice } from '../pending-legal-review-notice';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';
import {
  createPrintDocument,
  openPrintWindow,
  sendToPrintWindow,
  serializePrintDocument,
  type PrintWindow,
} from '@/lib/browser-print/print-window';
import { useWorkspaceTimeZone } from '@/components/entitlements-provider';
import { formatWorkspaceDateTime } from '@/lib/timezone';
import { REGISTER_KIND_WORDS } from '@/lib/pharmacy/plain-language';
import { registerPrintTotals } from '@/lib/pharmacy/register-print';
import { trpc } from '@/lib/trpc';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { batchNumberLabel } from '@/lib/pharmacy/unrecorded-batch';
import { AccessDeniedState, WorkspaceState, isAccessDenied } from './field';

const lateBalanceLabel = 'Balance at time of late entry';
const cell = 'break-words px-2 py-1.5 align-top text-xs text-text-body';
const head = 'px-2 py-1.5 text-left font-mono text-xs tracking-wide text-text-muted uppercase';

export function ControlledRegisterConsole() {
  const timeZone = useWorkspaceTimeZone();
  const page = useRef<HTMLDivElement>(null);
  const [printError, setPrintError] = useState(false);
  const [branchId, setBranchId] = useState('');
  const [correctsEntryId, setCorrectsEntryId] = useState('');
  const [reason, setReason] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [staffProfileId, setStaffProfileId] = useState('');
  const [pin, setPin] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const branches = trpc.pharmacySafety.branches.useQuery();
  // Only branches the server listed are offered; a sole branch is picked automatically.
  const selected =
    branches.data?.find((branch) => branch.id === branchId)?.id ?? branches.data?.[0]?.id ?? '';
  const noBranch = branches.data?.length === 0;
  const register = trpc.pharmacySafety.controlledRegister.useQuery(
    { branchId: selected },
    { enabled: Boolean(selected) }
  );
  const pharmacists = trpc.pharmacySafety.controlledPharmacists.useQuery();
  const correct = trpc.pharmacySafety.recordCorrection.useMutation({
    onSuccess: async (result) => {
      if (result && 'blocked' in result) {
        setFormError(result.blocked);
        setPin('');
        return;
      }
      setReason('');
      setPin('');
      setFormError(null);
      await register.refetch();
    },
    onError: (error) => setFormError(error.message),
  });

  async function printRegister() {
    // DEV-973: an isolated window that prints itself, so this page never freezes.
    let popup: PrintWindow | null = null;
    try {
      popup = page.current ? openPrintWindow('width=1100,height=800') : null;
    } catch {
      popup = null;
    }
    if (!popup || !page.current) {
      setPrintError(true);
      return;
    }
    const doc = createPrintDocument('Controlled medicine register');
    const heading = doc.createElement('h1');
    heading.textContent = 'Controlled medicine register';
    const branchName =
      branches.data?.find((branch) => branch.id === selected)?.name ?? 'This branch';
    const stamp = doc.createElement('p');
    stamp.textContent = `Printed ${formatWorkspaceDateTime(new Date(), timeZone)} · ${branchName}`;
    const style = doc.createElement('style');
    style.textContent =
      '@page { size: landscape; margin: 12mm; } body { font: 11px sans-serif; color: #222; } table { border-collapse: collapse; width: 100%; } th, td { border: 1px solid #222; padding: 4px; text-align: left; vertical-align: top; } thead { display: table-header-group; } tr { break-inside: avoid; }';
    doc.head.append(style);
    doc.body.append(heading, stamp, doc.importNode(page.current, true));
    try {
      await sendToPrintWindow(popup, serializePrintDocument(doc));
    } catch {
      setPrintError(true);
      return;
    }
    setPrintError(false);
  }

  // #979: a refused branch read is "not permitted", not an empty "No branch" picker.
  if (isAccessDenied(branches.error)) {
    return (
      <div className="min-w-0 space-y-4">
        <PageHeader
          eyebrow="Pharmacy"
          heading="Controlled register"
          description="Append-only sales, purchases, supplier returns and corrections for this branch."
        />
        <AccessDeniedState title="You do not have controlled-register access">
          The controlled register is restricted to users holding the pharmacy safety permission.
        </AccessDeniedState>
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-4">
      <PageHeader
        actions={
          <Button
            type="button"
            variant="outline"
            className="h-9"
            disabled={!register.data?.entries.length}
            onClick={printRegister}
          >
            Print register
          </Button>
        }
        eyebrow="Pharmacy"
        heading="Controlled register"
        description="Append-only sales, purchases, supplier returns and corrections for this branch."
      />
      {printError ? (
        <p className="text-xs text-destructive" role="alert">
          Allow the print window, then try Print register again.
        </p>
      ) : null}
      {branches.isLoading ? (
        <WorkspaceState title="Loading branches">Finding the branches you work at.</WorkspaceState>
      ) : null}
      {noBranch ? (
        <WorkspaceState title="No branch is assigned to you">
          <p>
            The controlled register opens only for branches you are assigned to, because it holds
            patient identity details. Nothing has been recorded or changed.
          </p>
          <p className="mt-2">
            Ask a workspace administrator to assign you in{' '}
            <Link
              href="/pharmacy/settings/branches"
              className="font-semibold text-text-strong underline underline-offset-4 focus-visible:rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              Branch assignments
            </Link>
            , then open this page again.
          </p>
        </WorkspaceState>
      ) : null}
      {branches.data?.length === 1 ? (
        <p className="text-xs text-text-muted">
          Branch{' '}
          <span className="ml-1 text-sm font-medium text-text-strong">{branches.data[0].name}</span>
        </p>
      ) : null}
      {branches.data && branches.data.length > 1 ? (
        <label className="block text-xs text-text-muted" htmlFor="register-branch">
          Branch
          <StudioSelect
            id="register-branch"
            className="mt-1 h-9 w-full max-w-sm rounded-md border border-border-subtle bg-surface-raised px-2 text-sm text-text-strong"
            value={selected}
            onChange={(event) => setBranchId(event.target.value)}
          >
            {branches.data.map((branch) => (
              <option key={branch.id} value={branch.id}>
                {branch.name}
              </option>
            ))}
          </StudioSelect>
        </label>
      ) : null}
      {branches.error ? (
        <p className="text-xs text-destructive" role="alert">
          {branches.error.message}
        </p>
      ) : null}
      {register.data?.pendingLegalReview ? (
        <PendingLegalReviewNotice provinceName={register.data.provinceName} />
      ) : null}
      {register.isLoading ? (
        <WorkspaceState title="Loading controlled register">Reading this branch.</WorkspaceState>
      ) : null}
      {register.error ? (
        <WorkspaceState title="Controlled register could not be loaded" tone="danger">
          {register.error.message}
        </WorkspaceState>
      ) : null}
      {register.data ? (
        <SectionCard title="Register" titleLevel={2}>
          {register.data.lateSaleAttentionCount > 0 && (
            <p className="mb-3 text-sm text-text-body">
              Needs attention · {register.data.lateSaleAttentionCount} late controlled{' '}
              {register.data.lateSaleAttentionCount === 1 ? 'sale' : 'sales'}
            </p>
          )}
          {Boolean(register.data.missingControlledSales?.length) && (
            <section aria-label="Controlled sale with no register entry" className="mb-3">
              <h3 className="text-sm font-medium text-text-strong">
                Controlled sale with no register entry
              </h3>
              <ul className="mt-1 space-y-1 text-sm text-text-body">
                {register.data.missingControlledSales.map((line) => (
                  <li key={line.saleLineId}>
                    {line.productName} ·{' '}
                    {line.receiptNumber === null
                      ? `Sale line ${line.saleLineId}`
                      : `Receipt #${line.receiptNumber}`}{' '}
                    · {formatWorkspaceDateTime(line.completedAt, timeZone)}
                    <MissingSaleReview
                      branchId={selected}
                      saleLineId={line.saleLineId}
                      onSaved={() => register.refetch()}
                    />
                  </li>
                ))}
              </ul>
            </section>
          )}
          {register.data.mayAcknowledge &&
            register.data.pendingLateLines.map((id) => {
              const row = register.data!.entries.find((entry) => entry.lateSaleLineId === id)!;
              return (
                <AcknowledgeLateSale
                  key={id}
                  branchId={selected}
                  saleLineId={id}
                  serial={row.serial}
                  onSaved={() => register.refetch()}
                />
              );
            })}
          {register.data.entries.length === 0 ? (
            <p className="text-xs text-text-muted">
              No rows yet. A sale or purchase of a controlled medicine adds the first one.
            </p>
          ) : (
            <>
              <RegisterCards entries={register.data.entries} />
              <div
                ref={page}
                role="region"
                aria-label="Controlled medicine register"
                tabIndex={0}
                className="hidden max-w-full overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:block"
              >
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="border-b border-border-subtle">
                      {[
                        'S. No.',
                        'Date',
                        'Prescriber',
                        'Patient',
                        'Drug',
                        'Manufacturer',
                        'Qty',
                        'Batch',
                        'Qualified person',
                        'Balance',
                      ].map((label) => (
                        <th className={head} key={label}>
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {register.data.entries.map((entry) => {
                      const drug =
                        entry.medicine?.productName ?? entry.line?.medicine.productName ?? '—';
                      const prescriber = entry.prescriber?.name ?? entry.prescriberName ?? '—';
                      const regNo =
                        entry.prescriber?.registrationNumber ?? entry.prescriberRegNo ?? '';
                      const open = entry.incidents.find((incident) => incident.status === 'OPEN');
                      return (
                        <tr className="border-b border-border-subtle" key={entry.id}>
                          <td className={`${cell} font-mono tabular-nums`}>{entry.serial}</td>
                          <td className={cell}>
                            {formatWorkspaceDateTime(entry.createdAt, timeZone)}
                            <span className="mt-0.5 block text-text-muted">
                              {entry.entryKind === 'OPENING'
                                ? REGISTER_KIND_WORDS.OPENING
                                : entry.entryKind === 'PURCHASE'
                                  ? 'Purchase'
                                  : entry.entryKind === 'CORRECTION'
                                    ? `Correction of ${entry.correctsEntry?.serial ?? '—'}`
                                    : entry.entryKind === 'RETURN_TO_SUPPLIER'
                                      ? supplierReturnLabel(entry, timeZone)
                                      : entry.originalSaleAt
                                        ? lateSaleLabel(entry, timeZone)
                                        : entry.emergency
                                          ? 'Emergency sale'
                                          : 'Sale'}
                              {entry.refEntry ? ` · repeats ${entry.refEntry.serial}` : ''}
                            </span>
                          </td>
                          <td className={cell}>
                            {prescriber}
                            {regNo ? (
                              <span className="mt-0.5 block text-text-muted">{regNo}</span>
                            ) : null}
                          </td>
                          <td className={cell}>
                            {entry.patient?.displayName ?? entry.counterpartyName ?? '—'}
                            {entry.patient?.cnic ? (
                              <span className="mt-0.5 block text-text-muted">
                                {entry.patient.cnic}
                              </span>
                            ) : null}
                            {entry.patientAddress ? (
                              <span className="mt-0.5 block text-text-muted">
                                {entry.patientAddress}
                              </span>
                            ) : null}
                          </td>
                          <td className={cell}>
                            {drug}
                            {entry.prescription?.sourceFileRef ? (
                              <span className="mt-0.5 block text-text-muted">
                                Rx {entry.prescription.sourceFileRef}
                                {entry.rxSerialWritten ? ' · serial written on Rx' : ''}
                              </span>
                            ) : null}
                            {entry.correctionReason ? (
                              <span className="mt-0.5 block text-text-muted">
                                {entry.correctionReason}
                              </span>
                            ) : null}
                          </td>
                          <td className={cell}>
                            {entry.manufacturer ?? entry.medicine?.manufacturer ?? '—'}
                          </td>
                          <td className={`${cell} text-right font-mono tabular-nums`}>
                            {entry.quantityCanonicalUnits}
                            {entry.balanceDelta ? (
                              <span className="mt-0.5 block text-text-muted">
                                {entry.balanceDelta > 0 ? '+' : ''}
                                {entry.balanceDelta}
                              </span>
                            ) : null}
                          </td>
                          <td className={`${cell} font-mono`}>
                            {batchNumberLabel(entry.batchNumber)}
                          </td>
                          <td className={cell}>
                            {entry.witnessStatement ??
                              (entry.lateDispatchAt ? 'No witness' : (entry.witnessName ?? '—'))}
                            {entry.signatureRef ? (
                              <span className="mt-0.5 block text-text-muted">
                                {entry.witnessStatement
                                  ? entry.recordedByName
                                  : entry.lateDispatchAt
                                    ? 'Owner confirmed'
                                    : entry.entryKind === 'RETURN_TO_SUPPLIER' &&
                                        entry.signatureRef.startsWith('solo-')
                                      ? 'Sender confirmed'
                                      : entry.signatureRef.startsWith('authenticator:')
                                        ? 'Approval code witnessed'
                                        : 'PIN witnessed'}
                              </span>
                            ) : null}
                            {open ? (
                              <span className="mt-0.5 block text-destructive">
                                Balance incident open
                              </span>
                            ) : null}
                          </td>
                          <td className={`${cell} text-right font-mono tabular-nums`}>
                            {entry.originalSaleAt
                              ? `${lateBalanceLabel} ${entry.runningBalance}`
                              : entry.runningBalance}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <RegisterTotals entries={register.data.entries} />
                </table>
              </div>
            </>
          )}
          {register.data.entries.length > 0 ? (
            <form
              className="mt-4 grid max-w-3xl gap-2 border-t border-border-subtle pt-3"
              onSubmit={(event) => {
                event.preventDefault();
                setFormError(null);
                const quantityCanonicalUnits = Number(quantity);
                if (!correctsEntryId || !Number.isInteger(quantityCanonicalUnits)) {
                  setFormError('Choose an entry and a whole number for the corrected quantity.');
                  return;
                }
                correct.mutate({
                  branchId: selected,
                  correctsEntryId,
                  correctionReason: reason.trim(),
                  quantityCanonicalUnits,
                  staffProfileId,
                  pin,
                });
              }}
            >
              <p className="text-xs text-text-muted">
                Corrections are new rows. Earlier rows stay as they were written. The quantity is
                the amount that should have been recorded. The balance change is calculated from
                that amount and cannot exceed the original quantity.
              </p>
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="text-xs text-text-muted" htmlFor="correct-entry">
                  Entry to correct
                  <StudioSelect
                    id="correct-entry"
                    className="mt-1 h-9 w-full rounded-md border border-border-subtle bg-surface-raised px-2 text-sm text-text-strong"
                    value={correctsEntryId}
                    onChange={(event) => setCorrectsEntryId(event.target.value)}
                    required
                  >
                    <option value="">Select serial</option>
                    {register.data.entries
                      .filter(
                        (entry) =>
                          (entry.entryKind === 'PURCHASE' || entry.entryKind === 'SALE') &&
                          !register.data.entries.some((other) => other.correctsEntryId === entry.id)
                      )
                      .map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {entry.serial} · {entry.entryKind} · {batchNumberLabel(entry.batchNumber)}
                        </option>
                      ))}
                  </StudioSelect>
                </label>
                <label className="text-xs text-text-muted" htmlFor="correct-pharmacist">
                  Qualified person
                  <StudioSelect
                    id="correct-pharmacist"
                    className="mt-1 h-9 w-full rounded-md border border-border-subtle bg-surface-raised px-2 text-sm text-text-strong"
                    value={staffProfileId}
                    onChange={(event) => setStaffProfileId(event.target.value)}
                    required
                  >
                    <option value="">Select</option>
                    {pharmacists.data?.map((staff) => (
                      <option key={staff.id} value={staff.id}>
                        {staff.name}
                      </option>
                    ))}
                  </StudioSelect>
                </label>
                <label className="text-xs text-text-muted sm:col-span-2" htmlFor="correct-reason">
                  Reason
                  <input
                    id="correct-reason"
                    className="mt-1 h-9 w-full rounded-md border border-border-subtle bg-surface-raised px-2 text-sm text-text-strong"
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    required
                    minLength={3}
                  />
                </label>
                <label className="text-xs text-text-muted" htmlFor="correct-qty">
                  Corrected quantity
                  <input
                    id="correct-qty"
                    className="mt-1 h-9 w-full rounded-md border border-border-subtle bg-surface-raised px-2 text-sm text-text-strong"
                    inputMode="numeric"
                    value={quantity}
                    onChange={(event) => setQuantity(event.target.value)}
                    required
                  />
                </label>
                <label className="text-xs text-text-muted" htmlFor="correct-pin">
                  Pharmacist PIN
                  <input
                    id="correct-pin"
                    type="password"
                    inputMode="numeric"
                    autoComplete="off"
                    className="mt-1 h-9 w-full rounded-md border border-border-subtle bg-surface-raised px-2 text-sm text-text-strong"
                    value={pin}
                    onChange={(event) => setPin(event.target.value)}
                    required
                  />
                </label>
              </div>
              {formError ? (
                <p className="text-xs text-destructive" role="alert">
                  {formError}
                </p>
              ) : null}
              <Button
                type="submit"
                variant="outline"
                className="h-9 w-fit"
                disabled={correct.isPending}
              >
                {correct.isPending ? 'Saving…' : 'Add correction'}
              </Button>
            </form>
          ) : null}
        </SectionCard>
      ) : null}
    </div>
  );
}

function MissingSaleReview({
  branchId,
  saleLineId,
  onSaved,
}: {
  branchId: string;
  saleLineId: string;
  onSaved: () => Promise<unknown>;
}) {
  const [reason, setReason] = useState('');
  const review = trpc.pharmacySafety.reviewMissingControlledSale.useMutation({
    onSuccess: async () => {
      await onSaved();
    },
  });
  return (
    <form
      className="mt-2 space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (reason.trim()) review.mutate({ branchId, saleLineId, reason });
      }}
    >
      <label className="block">
        Review reason
        <Textarea
          required
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </label>
      <Button
        type="submit"
        variant="outline"
        size="touch"
        disabled={!reason.trim() || review.isPending || review.isSuccess}
      >
        Mark reviewed
      </Button>
      {review.error && (
        <p role="alert" className="text-sm text-destructive">
          {review.error.message}
        </p>
      )}
    </form>
  );
}

function AcknowledgeLateSale({
  branchId,
  saleLineId,
  serial,
  onSaved,
}: {
  branchId: string;
  saleLineId: string;
  serial: number;
  onSaved: () => Promise<unknown>;
}) {
  const acknowledge = trpc.pharmacySafety.acknowledgeLateSale.useMutation({
    onSuccess: async () => {
      await onSaved();
    },
  });
  return (
    <div className="mb-2">
      <Button
        variant="outline"
        size="touch"
        disabled={acknowledge.isPending || acknowledge.isSuccess}
        onClick={() => acknowledge.mutate({ branchId, saleLineId })}
      >
        Acknowledge late entry #{serial}
      </Button>
      {acknowledge.error && (
        <p role="alert" className="text-sm text-destructive">
          {acknowledge.error.message}
        </p>
      )}
    </div>
  );
}
type ShownEntry = {
  id: string;
  serial: number;
  createdAt: Date;
  entryKind: string;
  emergency: boolean;
  balanceDelta: number;
  runningBalance: number;
  quantityCanonicalUnits: number;
  /** DEV-853: null when the lot's batch number was never recorded. */
  batchNumber: string | null;
  inventoryLotId: string;
  witnessName: string | null;
  witnessStatement?: string | null;
  correctionReason: string | null;
  patientAddress: string | null;
  counterpartyName: string | null;
  prescriberName: string | null;
  manufacturer: string | null;
  medicine: { productName: string; manufacturer: string | null } | null;
  patient: { displayName: string; cnic: string | null } | null;
  prescriber: { name: string; registrationNumber: string } | null;
  line: { medicine: { productName: string } } | null;
  correctsEntry: { serial: number } | null;
  originalSaleAt?: Date | null;
  lateEntryReason?: string | null;
  lateDispatchAt?: Date | null;
  sentByName?: string | null;
  recordedByName?: string | null;
  supplierReturnReason?: string | null;
  signatureRef?: string | null;
  sourcePurchase: { serial: number } | null;
  refEntry: { serial: number } | null;
};

function RegisterTotals({ entries }: { entries: readonly ShownEntry[] }) {
  const totals = registerPrintTotals(entries);
  const closing = totals.closing
    .map((row) => `${batchNumberLabel(row.batchNumber)} balance ${row.runningBalance}`)
    .join(' · ');
  return (
    <tfoot>
      <tr className="border-t border-border-subtle">
        <td className={cell} colSpan={10}>
          {totals.rows} rows · in {totals.unitsIn} · out {totals.unitsOut}
          {closing ? ` · ${closing}` : ''}
        </td>
      </tr>
    </tfoot>
  );
}

function lateSaleLabel(entry: ShownEntry, timeZone: string) {
  return `Late sale entry · Sold ${formatWorkspaceDateTime(entry.originalSaleAt!, timeZone)} · Recorded ${formatWorkspaceDateTime(entry.createdAt, timeZone)} by ${entry.recordedByName ?? 'Name unavailable'} · ${entry.lateEntryReason}`;
}
function supplierReturnLabel(
  entry: Pick<
    ShownEntry,
    | 'sourcePurchase'
    | 'lateDispatchAt'
    | 'createdAt'
    | 'sentByName'
    | 'recordedByName'
    | 'supplierReturnReason'
    | 'signatureRef'
  >,
  timeZone: string
) {
  const label = `Returned to supplier · purchase ${entry.sourcePurchase?.serial ?? '—'}`;
  if (entry.lateDispatchAt)
    return `${label} · Recorded late, no witness · Sent by ${entry.sentByName ?? 'Name unavailable'} on ${formatWorkspaceDateTime(entry.lateDispatchAt, timeZone)} · Recorded by ${entry.recordedByName ?? 'Name unavailable'} on ${formatWorkspaceDateTime(entry.createdAt, timeZone)} · Reason: ${entry.supplierReturnReason ?? '—'}`;
  if (entry.signatureRef?.startsWith('solo-'))
    return `${label} · No second person available · Reason: ${entry.supplierReturnReason ?? '—'}`;
  return label;
}

function RegisterCards({ entries }: { entries: readonly ShownEntry[] }) {
  const timeZone = useWorkspaceTimeZone();
  const totals = registerPrintTotals(entries);
  return (
    <div className="space-y-2 md:hidden">
      {entries.map((entry) => {
        const drug = entry.medicine?.productName ?? entry.line?.medicine.productName ?? '—';
        return (
          <article className="rounded-md border border-border-subtle p-3 text-xs" key={entry.id}>
            <p className="font-mono text-text-strong">
              {entry.serial} · {formatWorkspaceDateTime(entry.createdAt, timeZone)}
            </p>
            {entry.entryKind === 'OPENING' && (
              <p className="mt-1 text-text-muted">{REGISTER_KIND_WORDS.OPENING}</p>
            )}
            {entry.originalSaleAt && (
              <p className="mt-1 text-text-muted">{lateSaleLabel(entry, timeZone)}</p>
            )}
            {entry.entryKind === 'RETURN_TO_SUPPLIER' && (
              <p className="mt-1 text-text-muted">{supplierReturnLabel(entry, timeZone)}</p>
            )}
            <p className="mt-1 text-text-body">
              {drug} · {batchNumberLabel(entry.batchNumber)} · qty {entry.quantityCanonicalUnits}
            </p>
            <p className="mt-1 text-text-muted">
              {entry.patient?.displayName ?? entry.counterpartyName ?? '—'} ·{' '}
              {entry.witnessStatement ??
                (entry.lateDispatchAt ? 'No witness' : (entry.witnessName ?? '—'))}{' '}
              · {entry.originalSaleAt ? lateBalanceLabel : 'balance'} {entry.runningBalance}
              {entry.witnessStatement && entry.recordedByName ? ` · ${entry.recordedByName}` : null}
            </p>
          </article>
        );
      })}
      <p className="text-xs text-text-muted">
        {totals.rows} rows · in {totals.unitsIn} · out {totals.unitsOut}
        {totals.closing
          .map((row) => ` · ${batchNumberLabel(row.batchNumber)} balance ${row.runningBalance}`)
          .join('')}
      </p>
    </div>
  );
}
