'use client';

import { SelectField as StudioSelect } from '@/components/ui/select-field';

import { useState } from 'react';
import Link from 'next/link';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/routers/_app';
import { trpc } from '@/lib/trpc';
import {
  IMPORT_FIELDS,
  IMPORT_MAX_BYTES,
  IMPORT_MAX_ROWS,
  OPENING_TEMPLATE,
  type ImportMapping,
} from '@/lib/pharmacy/migration/owner-import-input';
import { BATCH_NOT_RECORDED, EXPIRY_NOT_RECORDED } from '@/lib/pharmacy/unrecorded-batch';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

type Outputs = inferRouterOutputs<AppRouter>['pharmacyOwnerImport'];
const control =
  'min-h-11 w-full min-w-0 rounded-sm border border-border-default bg-surface-raised px-3 text-sm text-text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';
const money = (minor: string) => {
  const value = BigInt(minor);
  return `PKR ${value / BigInt(100)}.${(value % BigInt(100)).toString().padStart(2, '0')}`;
};

type Destination = { branchId: string; stockLocationId: string };

function initialDestination(data: Outputs['options'], hint?: string): Destination {
  const branchId =
    hint === undefined && data.branches.length === 1
      ? data.branches[0].id
      : (data.branches.find((branch) => branch.id === hint)?.id ?? '');
  const locations = data.locations.filter((location) => location.branchId === branchId);
  const preferred = locations.find((location) => location.isDefault);
  return {
    branchId,
    stockLocationId: preferred?.id ?? (locations.length === 1 ? locations[0].id : ''),
  };
}

export function OwnerImportWizard({ initialBranchId }: { initialBranchId?: string }) {
  const options = trpc.pharmacyOwnerImport.options.useQuery(undefined, { retry: false });
  const upload = trpc.pharmacyOwnerImport.upload.useMutation();
  const dryRun = trpc.pharmacyOwnerImport.preview.useMutation();
  const commit = trpc.pharmacyOwnerImport.commit.useMutation();
  const [source, setSource] = useState<{ fileName: string; content: string } | null>(null);
  const [sheet, setSheet] = useState<Outputs['upload'] | null>(null);
  const [mapping, setMapping] = useState<ImportMapping>({});
  const [destination, setDestination] = useState<Destination | null>(null);
  const [review, setReview] = useState<{
    destination: Destination;
    preview: Outputs['preview'];
  } | null>(null);
  // A late response belongs only to the selection that requested it.
  const preview = review && review.destination === destination ? review.preview : null;
  const branchId = destination?.branchId ?? '';
  const stockLocationId = destination?.stockLocationId ?? '';
  const locations =
    options.data?.locations.filter((location) => location.branchId === branchId) ?? [];
  const inventoryHref = branchId
    ? `/pharmacy/inventory?${new URLSearchParams({ branch: branchId })}`
    : '/pharmacy/inventory';
  const [receipt, setReceipt] = useState<Outputs['commit'] | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const hasCostWarnings = preview?.lines.some((line) => Boolean(line.warnings?.length)) ?? false;
  const busy = reading || upload.isPending || dryRun.isPending || commit.isPending;
  const clearPreview = () => {
    setReview(null);
    setConfirmed(false);
    setError('');
  };
  // Seed once after a successful options read. Never redirect an existing selection
  // to another branch or shelf when permissions or defaults change on a refetch.
  if (options.data && !options.isPending && !options.error && !receipt) {
    if (!destination) {
      setDestination(initialDestination(options.data, initialBranchId));
    } else if (branchId && !options.data.branches.some((branch) => branch.id === branchId)) {
      setDestination({ branchId: '', stockLocationId: '' });
      clearPreview();
    } else if (stockLocationId && !locations.some((location) => location.id === stockLocationId)) {
      setDestination({ branchId, stockLocationId: '' });
      clearPreview();
    }
  }
  const denied =
    options.error?.data?.code === 'FORBIDDEN' || options.error?.data?.code === 'UNAUTHORIZED';

  async function chooseFile(file?: File) {
    setSource(null);
    setSheet(null);
    setMapping({});
    clearPreview();
    if (!file) return;
    if (!/\.(csv|xlsx)$/i.test(file.name) || file.size === 0 || file.size > IMPORT_MAX_BYTES) {
      setError('Choose a nonempty CSV or XLSX file up to 1 MiB.');
      return;
    }
    setReading(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      const next = { fileName: file.name, content: btoa(binary) };
      const result = await upload.mutateAsync(next);
      setSource(next);
      setSheet(result);
      setMapping(result.mapping);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : 'The upload could not be read. Choose the file again.'
      );
    } finally {
      setReading(false);
    }
  }

  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        eyebrow="Pharmacy inventory · Owner setup"
        heading="Import opening stock"
        description="Upload the stock list from your old system, match its columns and check the counts before saving."
        actions={
          <Link href={inventoryHref} className={buttonVariants({ variant: 'secondary' })}>
            Back to Inventory
          </Link>
        }
      />
      {options.isPending ? (
        <SectionCard title="Loading import access" titleLevel={2}>
          <p role="status">Loading your branches and stock locations…</p>
        </SectionCard>
      ) : options.error ? (
        <SectionCard
          title={denied ? 'Owner access required' : 'Could not load import setup'}
          titleLevel={2}
        >
          <p role="alert" className="text-sm text-text-muted">
            {denied
              ? 'A workspace administrator with Pharmacy Inventory enabled must import opening stock.'
              : 'Your setup could not be loaded. Try again.'}
          </p>
          {!denied && (
            <Button variant="secondary" className="mt-4" onClick={() => void options.refetch()}>
              Retry setup
            </Button>
          )}
        </SectionCard>
      ) : receipt ? (
        <SectionCard title="Opening stock saved" titleLevel={2}>
          <div role="status" className="space-y-3 text-sm text-text-body">
            <StatusPill
              status="success"
              label={receipt.replayed ? 'Already saved · receipt recovered' : 'Saved'}
            />
            <p>
              {receipt.totalUnits} single units added · Opening stock value{' '}
              {money(receipt.totalValueMinor)}.
            </p>
            {!!receipt.recallHolds?.length && (
              <ul className="list-disc space-y-1 break-words pl-5">
                {receipt.recallHolds.map((hold) => (
                  <li key={hold.sourceRef}>
                    {hold.sourceRef} · {hold.units} units quarantined at posting under recall{' '}
                    {hold.reference}.
                  </li>
                ))}
              </ul>
            )}
            <p className="break-all font-mono text-xs">Receipt reference {receipt.sessionId}</p>
            <p>
              Your counted quantities are now in inventory. Each reason for a difference was saved
              with its row. This import does not ask a second person to sign off.
            </p>
          </div>
          <Link href={inventoryHref} className={buttonVariants({ className: 'mt-5' })}>
            View inventory
          </Link>
        </SectionCard>
      ) : !options.data?.branches.length || !options.data.locations.length ? (
        <SectionCard title="Set up a branch and stock location first" titleLevel={2}>
          <p className="text-sm text-text-muted">
            Opening stock needs an active branch and an active stock location. Complete these in
            Pharmacy setup and Inventory, then return here.
          </p>
          <Link
            href="/pharmacy"
            className={buttonVariants({ variant: 'secondary', className: 'mt-4' })}
          >
            Pharmacy setup
          </Link>
        </SectionCard>
      ) : (
        <>
          <nav aria-label="Import progress">
            <ol className="flex flex-wrap gap-3 text-sm text-text-muted">
              {['Upload', 'Match columns', 'Review and save'].map((step, index) => (
                <li
                  key={step}
                  aria-current={index === (preview ? 2 : sheet ? 1 : 0) ? 'step' : undefined}
                  className={
                    index === (preview ? 2 : sheet ? 1 : 0) ? 'font-semibold text-text-strong' : ''
                  }
                >
                  {index + 1}. {step}
                </li>
              ))}
            </ol>
          </nav>
          {error && (
            <div
              role="alert"
              id="import-error"
              className="space-y-3 rounded-sm border border-destructive p-4 text-sm text-destructive"
            >
              <p>{error}</p>
              <p className="text-text-body">
                {preview
                  ? 'If the connection failed, retry Save opening stock with the same reviewed file to recover its receipt safely. If the stock could not be saved because of errors, fix them and preview the changes again.'
                  : sheet
                    ? 'No inventory has changed. Review the column mapping or choose a corrected file, then preview the changes again.'
                    : 'No inventory has changed. Check the file format against the CSV template, then choose the corrected file.'}
              </p>
              {!preview && <ImportCorrectionLinks hasMapping={Boolean(sheet)} />}
            </div>
          )}
          <SectionCard
            id="import-upload"
            tabIndex={-1}
            title="1. Upload the opening count"
            titleLevel={2}
          >
            <p className="mb-4 text-sm text-text-muted">
              Complete opening imports before sales or receiving begin. If this branch has started
              trading, load new stock through{' '}
              <Link href="/pharmacy/purchasing/receiving" className="underline">
                Goods in
              </Link>{' '}
              instead. Publish your medicines and configure their packs first. Counts and costs use
              single units (tablets, capsules, ml); printed MRP is per selected pack. Physical
              counts are entered separately from the old system’s quantities. Large stock files may
              use several files with distinct medicine/batch/pack rows.
            </p>
            <div className="mb-5 flex flex-wrap gap-3">
              <a
                href={`data:text/csv;charset=utf-8,${encodeURIComponent(OPENING_TEMPLATE)}`}
                download="pharmacy-opening-stock.csv"
                className={buttonVariants({ variant: 'secondary' })}
              >
                Download CSV template
              </a>
              <MedicineCatalogLink />
            </div>
            <div className="grid min-w-0 gap-4 md:grid-cols-2">
              <label className="space-y-2 text-sm text-text-body">
                <span>Branch</span>
                <StudioSelect
                  className={control}
                  value={branchId}
                  disabled={busy}
                  onChange={(event) => {
                    setDestination(initialDestination(options.data!, event.target.value));
                    clearPreview();
                  }}
                >
                  <option value="">Choose branch</option>
                  {options.data.branches.map((branch) => (
                    <option key={branch.id} value={branch.id}>
                      {branch.name}
                    </option>
                  ))}
                </StudioSelect>
              </label>
              <div className="space-y-2 text-sm text-text-body">
                <label htmlFor="opening-stock-location">Stock location</label>
                {/* Discard the old menu before it can emit a reset for the previous branch's shelf. */}
                <StudioSelect
                  key={branchId}
                  className={control}
                  id="opening-stock-location"
                  aria-describedby={
                    branchId && !locations.length ? 'opening-location-help' : undefined
                  }
                  value={stockLocationId}
                  disabled={busy || !locations.length}
                  onChange={(event) => {
                    setDestination({ branchId, stockLocationId: event.target.value });
                    clearPreview();
                  }}
                >
                  <option value="">Choose stock location</option>
                  {locations.map((location) => (
                    <option key={location.id} value={location.id}>
                      {location.name}
                    </option>
                  ))}
                </StudioSelect>
                {branchId && !locations.length && (
                  <span
                    id="opening-location-help"
                    role="status"
                    className="block text-sm text-text-muted"
                  >
                    This branch has no stock location for opening stock. Set up a shelf, rack,
                    fridge or safe in Inventory.
                  </span>
                )}
              </div>
              <label className="space-y-2 text-sm text-text-body md:col-span-2">
                <span>CSV or XLSX file</span>
                <Input
                  type="file"
                  accept=".csv,.xlsx"
                  disabled={busy}
                  className="min-h-11"
                  aria-describedby="upload-help"
                  aria-invalid={Boolean(error && !sheet)}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.currentTarget.value = '';
                    void chooseFile(file);
                  }}
                />
              </label>
            </div>
            <p id="upload-help" className="mt-3 text-sm text-text-muted">
              Up to 1 MiB, {IMPORT_MAX_ROWS} stock rows and 40 columns. XLSX: one populated
              worksheet with plain values. Preserve barcode leading zeroes using text cells. CSV:
              UTF-8, comma separated.
            </p>
            {busy && (
              <p role="status" className="mt-3 text-sm text-text-muted">
                {commit.isPending
                  ? 'Saving opening stock…'
                  : dryRun.isPending
                    ? 'Preparing your preview…'
                    : 'Reading and checking your upload…'}
              </p>
            )}
          </SectionCard>
          {sheet && source && (
            <SectionCard
              id="import-mapping"
              tabIndex={-1}
              title="2. Match your columns"
              titleLevel={2}
            >
              <p className="mb-5 break-words text-sm text-text-muted">
                {source.fileName} · {sheet.rowCount} stock rows. Check each suggested match. Columns
                you leave unmatched are ignored.
              </p>
              <div className="grid min-w-0 gap-4 md:grid-cols-2 xl:grid-cols-3">
                {IMPORT_FIELDS.map(([field, label, required]) => (
                  <label key={field} className="min-w-0 space-y-2 text-sm text-text-body">
                    <span id={`import-label-${field}`}>
                      {label}
                      {required ? ' *' : ' (optional)'}
                    </span>
                    <StudioSelect
                      aria-labelledby={`import-label-${field}`}
                      className={control}
                      value={mapping[field] ?? ''}
                      disabled={busy}
                      onChange={(event) => {
                        setMapping({
                          ...mapping,
                          [field]:
                            event.target.value === '' ? undefined : Number(event.target.value),
                        });
                        clearPreview();
                      }}
                    >
                      <option value="">Choose column</option>
                      {sheet.headers.map((header, index) => (
                        <option value={index} key={index}>
                          {header}
                        </option>
                      ))}
                    </StudioSelect>
                    {mapping[field] !== undefined && (
                      <span className="block break-words text-xs text-text-muted">
                        Sample: {sheet.sample[0]?.[mapping[field]!] || '(empty)'}
                      </span>
                    )}
                  </label>
                ))}
              </div>
              <p className="mt-4 text-sm text-text-muted">
                * Required. Use plain numbers without currency symbols or thousands separators. PKR
                amounts allow up to two decimal places. Enter whole numbers for both quantities,
                including 0. Give a reason for each difference.
              </p>
              <Button
                className="mt-5 min-h-11"
                disabled={
                  busy ||
                  !branchId ||
                  !stockLocationId ||
                  IMPORT_FIELDS.some(
                    ([field, , required]) => required && mapping[field] === undefined
                  )
                }
                onClick={async () => {
                  clearPreview();
                  try {
                    if (!destination || !branchId || !stockLocationId) return;
                    const result = await dryRun.mutateAsync({
                      ...source,
                      branchId,
                      stockLocationId,
                      mapping,
                    });
                    setReview({ destination, preview: result });
                  } catch (failure) {
                    setError(
                      failure instanceof Error
                        ? failure.message
                        : 'The preview could not be prepared. Your stock has not changed.'
                    );
                  }
                }}
              >
                Preview changes
              </Button>
            </SectionCard>
          )}
          {preview && source && (
            <SectionCard title="3. Review and save" titleLevel={2}>
              <div role="status" className="mb-4 space-y-2 text-sm text-text-body">
                <StatusPill
                  status={preview.canCommit ? (hasCostWarnings ? 'warning' : 'success') : 'blocked'}
                  tone={preview.canCommit && hasCostWarnings ? 'warning' : undefined}
                  label={
                    preview.canCommit
                      ? hasCostWarnings
                        ? 'Review cost warnings'
                        : 'Ready to save'
                      : 'Fix errors before saving'
                  }
                />
                <p>
                  {preview.lines.filter((line) => line.errors.length === 0).length} of{' '}
                  {preview.lines.length} valid rows · {preview.totalUnits} counted single units ·{' '}
                  {money(preview.totalValueMinor)} opening stock value.
                </p>
                <p>
                  Previewing the file does not change inventory. Rejected rows are excluded from
                  these totals. Each valid row adds the quantity you counted as a new opening lot.
                  The old system’s quantity is only for comparison. Previously imported lots cannot
                  be imported again.
                </p>
              </div>
              {preview.blockers.length > 0 && (
                <ul className="mb-4 list-disc space-y-2 pl-5 text-sm text-destructive">
                  {preview.blockers.map((blocker) => (
                    <li key={blocker}>
                      {blocker}
                      {blocker.startsWith('This branch has started trading') && (
                        <>
                          {' '}
                          <Link href="/pharmacy/purchasing/receiving" className="underline">
                            Go to Goods in
                          </Link>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {!preview.canCommit && (
                <div className="mb-5 space-y-3 text-sm text-text-body">
                  <p>
                    Fix the listed errors in your source file or column mapping, then preview the
                    changes again. Resolve every error before saving.
                  </p>
                  <ImportCorrectionLinks hasMapping />
                </div>
              )}
              <Table
                containerProps={{
                  role: 'region',
                  'aria-label': 'Import preview',
                  tabIndex: 0,
                  className:
                    'overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                }}
              >
                <caption className="sr-only">
                  Opening stock rows, count differences, cost warnings and blocking validation
                  errors
                </caption>
                <TableHeader>
                  <TableRow>
                    <TableHead>Row / source</TableHead>
                    <TableHead>Medicine / pack / batch</TableHead>
                    <TableHead>Expiry</TableHead>
                    <TableHead numeric>In stock now</TableHead>
                    <TableHead numeric>Old system</TableHead>
                    <TableHead numeric>Counted / added</TableHead>
                    <TableHead numeric>New total</TableHead>
                    <TableHead numeric>Difference</TableHead>
                    <TableHead>Check</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.lines.map((line) => (
                    <TableRow key={line.rowNumber}>
                      <TableCell className="max-w-48 whitespace-normal break-words">
                        {line.rowNumber} · {line.sourceRef || 'Missing reference'}
                      </TableCell>
                      <TableCell className="min-w-48 max-w-72 whitespace-normal break-words">
                        {line.medicineName || 'Unmatched medicine'}
                        <br />
                        {line.packReference} · {line.batchNumber || BATCH_NOT_RECORDED}
                        <br />
                        {line.unitsPerPack === null
                          ? 'Unknown conversion'
                          : `${line.unitsPerPack} single units per pack`}
                      </TableCell>
                      <TableCell>
                        {line.expiryDate
                          ? new Date(line.expiryDate)
                              .toISOString()
                              .slice(0, line.expiryPrecision === 'MONTH' ? 7 : 10)
                          : EXPIRY_NOT_RECORDED}
                      </TableCell>
                      <TableCell numeric>{line.currentUnits}</TableCell>
                      <TableCell numeric>{line.expectedUnits ?? 'Invalid'}</TableCell>
                      <TableCell numeric>{line.countedUnits ?? 'Invalid'}</TableCell>
                      <TableCell numeric>{line.proposedUnits ?? 'Unknown'}</TableCell>
                      <TableCell numeric>{line.varianceUnits ?? 'Unknown'}</TableCell>
                      <TableCell className="min-w-64 max-w-96 whitespace-normal">
                        {line.errors.length ? (
                          <>
                            <ul className="list-disc space-y-1 pl-4 text-destructive">
                              {line.errors.map((message) => (
                                <li key={message}>{message}</li>
                              ))}
                            </ul>
                            {line.errors.some((message) =>
                              message.startsWith('Match exactly one published medicine pack')
                            ) && <PackMatchHelp line={line} />}
                          </>
                        ) : (
                          <>
                            <StatusPill
                              status={line.warnings?.length ? 'warning' : 'success'}
                              tone={line.warnings?.length ? 'warning' : undefined}
                              label={line.warnings?.length ? 'Review cost basis' : 'Ready'}
                            />
                            <p className="mt-2 text-xs">
                              MRP {money(String(line.printedMrpMinor))} per pack · Cost{' '}
                              {money(String(line.unitCostMinor))} per tablet/unit
                            </p>
                          </>
                        )}
                        {Boolean(line.warnings?.length) && (
                          <ul className="mt-2 list-disc space-y-1 pl-4 text-warning">
                            {line.warnings.map((message) => (
                              <li key={message}>{message}</li>
                            ))}
                          </ul>
                        )}
                        {line.varianceNote && (
                          <p className="mt-2 break-words text-xs text-text-muted">
                            Reason for the difference: {line.varianceNote}
                          </p>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <label className="mt-5 flex min-h-11 items-start gap-3 text-sm text-text-body">
                <input
                  type="checkbox"
                  className="mt-1 size-5 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-ring"
                  checked={confirmed}
                  disabled={busy || !preview.canCommit}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
                <span>
                  I verified the physical counts, unit costs, printed pack MRPs, pack conversions,
                  batches, expiry dates and destination, and reviewed every cost warning. Save all
                  rows as opening stock and record their value.
                </span>
              </label>
              <Button
                className="mt-4 min-h-11"
                disabled={busy || !preview.canCommit || !confirmed}
                onClick={async () => {
                  setError('');
                  try {
                    setReceipt(
                      await commit.mutateAsync({
                        ...source,
                        branchId,
                        stockLocationId,
                        mapping,
                        previewHash: preview.previewHash,
                        confirmed: true,
                      })
                    );
                  } catch (failure) {
                    setError(
                      failure instanceof Error
                        ? failure.message
                        : 'The save could not be confirmed. Retry with the same file to recover the receipt.'
                    );
                  }
                }}
              >
                {commit.isPending ? 'Saving opening stock…' : 'Save opening stock'}
              </Button>
              <p className="mt-3 text-sm text-text-muted">
                The whole file is saved once. A retry recovers the same receipt without adding stock
                twice. Explain every difference in counts. This import does not ask a second person
                to sign off.
              </p>
            </SectionCard>
          )}
        </>
      )}
    </div>
  );
}

function MedicineCatalogLink() {
  return (
    <Link
      href="/pharmacy/medicines"
      target="_blank"
      rel="noopener noreferrer"
      prefetch={false}
      className={buttonVariants({
        variant: 'secondary',
        size: 'touch',
        className: 'h-auto min-h-11 whitespace-normal text-center',
      })}
    >
      Medicine catalog and packs (new tab)
    </Link>
  );
}

function PackMatchHelp({ line }: { line: Outputs['preview']['lines'][number] }) {
  return (
    <div className="mt-2 space-y-2 text-sm text-text-body">
      {!line.packReference ? (
        <p>Check the column mapping or add the pack barcode or pack ID to this row.</p>
      ) : !line.medicineName ? (
        <p>
          Open Medicine reference connectors, then Packs for receiving. Find the correct pack and
          copy its barcode or ID into your file. If the medicine is missing, ask a catalog editor to
          save a draft under Add medicine for review and publication.
        </p>
      ) : line.unitsPerPack === null ? (
        <p>
          Check the number of single units in this pack under Medicine reference connectors, then
          Packs for receiving.
        </p>
      ) : (
        <p>Ask a catalog reviewer to check that this medicine is published for sale.</p>
      )}
      <MedicineCatalogLink />
    </div>
  );
}

function ImportCorrectionLinks({ hasMapping }: { hasMapping: boolean }) {
  return (
    <div className="flex flex-wrap gap-3">
      {hasMapping && (
        <a
          href="#import-mapping"
          className={buttonVariants({ variant: 'secondary', size: 'touch' })}
        >
          Review column mapping
        </a>
      )}
      <a href="#import-upload" className={buttonVariants({ variant: 'secondary', size: 'touch' })}>
        Choose a corrected file
      </a>
    </div>
  );
}
