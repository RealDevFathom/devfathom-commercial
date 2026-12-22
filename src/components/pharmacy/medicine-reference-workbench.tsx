'use client';

import { SelectField as StudioSelect } from '@/components/ui/select-field';

import { browserUuid } from '@/lib/browser-uuid';

import { memo, useRef, useState } from 'react';
import { Download, FileSpreadsheet, Loader2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { PinAwareMessage } from '@/components/pharmacy/pin-aware-message';
import { useOwnerSelfApprovalCopy } from '@/components/pharmacy/own-approval-copy';
import { askReviewers } from '@/components/pharmacy/catalogue-approval-queue';

import { MedicinePackSetup } from './medicine-pack-setup';

import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import {
  chunkReferenceRows,
  DRAP_REGISTRY_CONNECTOR_ID,
  DRAP_REGISTRY_LABEL,
  DrapRegistryFileConnector,
  drapRegistryMapping,
  formulaSafeCell,
  ManualFileConnector,
  MEDICINE_REFERENCE_FIELDS,
  REFERENCE_BATCH_MAX_ROWS,
  REFERENCE_FILE_MAX_ROWS,
  referenceFileRowLimitMessage,
  type ManualMappingTemplate,
  type NormalizedMedicineReferenceRow,
  type ReferenceUploadChunk,
} from '@/lib/pharmacy/reference-connectors';
import { notRecordedFields, STRENGTH_NOT_RECORDED } from '@/lib/pharmacy/medicine';
import { trpc } from '@/lib/trpc';

type ConnectorHealth = {
  id: string;
  label: string;
  enabled: boolean;
  status: 'READY' | 'DISABLED';
  detail: string;
};

type ReferenceSource = 'manual-file' | typeof DRAP_REGISTRY_CONNECTOR_ID;

type ParsedFile = {
  name: string;
  headers: string[];
  rows: Array<Record<string, unknown>>;
};

type ChunkedUpload = {
  source: ReferenceSource;
  fileName: string;
  chunks: ReferenceUploadChunk[];
  nextIndex: number;
  failure: string | null;
};

const REFERENCE_FILE_MAX_BYTES = 10 * 1024 * 1024;
const PREVIEW_DISPLAY_ROWS = 500;
// Each request processes a server-side slice; a RUNNING result means the same part must be
// re-sent to continue from the stored cursor. Bounded so a stuck run cannot loop forever.
const MAX_CALLS_PER_PART = 20;

function parseCsv(text: string): {
  headers: string[];
  rows: Array<Record<string, unknown>>;
} {
  const matrix: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (character === '"') {
      if (quoted && text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else quoted = !quoted;
    } else if (character === ',' && !quoted) {
      row.push(cell);
      cell = '';
    } else if ((character === '\n' || character === '\r') && !quoted) {
      if (character === '\r' && text[index + 1] === '\n') index += 1;
      row.push(cell);
      if (row.some((value) => value.length)) matrix.push(row);
      row = [];
      cell = '';
    } else cell += character;
  }
  row.push(cell);
  if (row.some((value) => value.length)) matrix.push(row);
  const headers = (matrix.shift() ?? []).map((value) => value.trim());
  return {
    headers,
    rows: matrix.map((values) =>
      Object.fromEntries(headers.map((header, index) => [header, values[index] ?? '']))
    ),
  };
}

function excelValue(value: unknown): unknown {
  if (value && typeof value === 'object' && 'result' in value) {
    return (value as { result?: unknown }).result ?? '';
  }
  return value;
}

async function parseFile(file: File): Promise<ParsedFile> {
  if (file.size > REFERENCE_FILE_MAX_BYTES) {
    throw new Error('Reference files are limited to 10 MB.');
  }
  if (file.name.toLowerCase().endsWith('.csv')) {
    const parsed = parseCsv(await file.text());
    const limitMessage = referenceFileRowLimitMessage(parsed.rows.length);
    if (limitMessage) throw new Error(limitMessage);
    return { name: file.name, ...parsed };
  }
  if (!file.name.toLowerCase().endsWith('.xlsx')) {
    throw new Error('Choose a CSV or Excel .xlsx file. Legacy .xls files are not accepted.');
  }
  const ExcelJS = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load((await file.arrayBuffer()) as never);
  const worksheet = workbook.worksheets[0];
  if (!worksheet) throw new Error('The workbook has no worksheet.');
  if (worksheet.actualRowCount > REFERENCE_FILE_MAX_ROWS + 1) {
    throw new Error(referenceFileRowLimitMessage(worksheet.actualRowCount - 1)!);
  }
  const matrix: unknown[][] = [];
  worksheet.eachRow({ includeEmpty: false }, (source) => {
    const values = Array.isArray(source.values) ? source.values.slice(1).map(excelValue) : [];
    matrix.push(values);
  });
  const headers = (matrix.shift() ?? []).map((value) => String(value ?? '').trim());
  return {
    name: file.name,
    headers,
    rows: matrix.map((values) =>
      Object.fromEntries(headers.map((header, index) => [header, values[index] ?? '']))
    ),
  };
}

function guessedMapping(headers: string[]): ManualMappingTemplate {
  const aliases: Record<string, string[]> = {
    productName: ['productname', 'product', 'medicine', 'name'],
    brandName: ['brandname', 'brand'],
    manufacturer: ['manufacturer', 'mah'],
    drapRegistrationNumber: ['drapregistrationnumber', 'drapregistration', 'registration'],
    strength: ['strength'],
    dosageForm: ['dosageform', 'form'],
    pack: ['pack', 'packsize', 'presentation'],
    barcode: ['barcode', 'gtin'],
    alias: ['alias', 'genericname', 'generic'],
    rx: ['rx', 'prescriptiononly'],
    restricted: ['restricted'],
    controlled: ['controlled'],
    rowSourceKey: ['rowsourcekey', 'sourcekey', 'id', 'code'],
    targetMedicineId: ['targetmedicineid', 'medicineid'],
  };
  const normalized = headers.map((header) => header.toLowerCase().replace(/[^a-z0-9]/g, ''));
  return Object.fromEntries(
    Object.entries(aliases).flatMap(([field, candidates]) => {
      const index = normalized.findIndex((header) => candidates.includes(header));
      return index < 0 ? [] : [[field, headers[index]!]];
    })
  );
}

function downloadTemplate() {
  const headers = [...MEDICINE_REFERENCE_FIELDS, 'rowSourceKey', 'targetMedicineId'];
  const example = [
    'Paracetamol',
    'Panadol',
    'GSK',
    '01234',
    '500 mg',
    'Tablet',
    '10 x 10',
    '0896000000000',
    'Acetaminophen',
    'false',
    'false',
    'false',
    'catalog-001',
    '',
  ];
  const csv = [headers, example]
    .map((row) => row.map((value) => `"${formulaSafeCell(value).replaceAll('"', '""')}"`).join(','))
    .join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  link.download = 'medicine-reference-mapping-template.csv';
  link.click();
  URL.revokeObjectURL(link.href);
}

function assertionEnvelope(assertedValue: unknown) {
  if (!assertedValue || typeof assertedValue !== 'object' || Array.isArray(assertedValue))
    return null;
  return assertedValue as {
    value?: unknown;
    batchId?: unknown;
    rowSourceKey?: unknown;
    rights?: { acquisition?: unknown };
    blockingIssues?: unknown;
  };
}

function referenceProposalSourceLabel(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || !('source' in payload)) return null;
  const source = payload.source;
  if (!source || typeof source !== 'object' || !('label' in source)) return null;
  return typeof source.label === 'string' ? source.label : null;
}

function referenceProposalValues(payload: unknown): Record<string, string> {
  if (!payload || typeof payload !== 'object' || !('values' in payload)) return {};
  const values = payload.values;
  if (!values || typeof values !== 'object' || Array.isArray(values)) return {};
  return Object.fromEntries(
    Object.entries(values).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    )
  );
}

/** Tracks in-flight commands by row so one row's request never disables or relabels another. */
function usePendingKeys() {
  const inFlight = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  async function run(key: string, task: () => Promise<unknown>) {
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    setPending(new Set(inFlight.current));
    try {
      await task();
    } catch {
      // The mutation's onError handler already announces the failure.
    } finally {
      inFlight.current.delete(key);
      setPending(new Set(inFlight.current));
    }
  }
  return { has: (key: string) => pending.has(key), run };
}

type CatalogueMatchMedicine = {
  productName: string;
  strength: string | null;
  dosageForm: string | null;
  drapRegistrationNumber: string | null;
  rx: boolean;
  controlled: boolean;
};

/** DEV-683: the catalogue medicine a confirmation would update, shown next to the proposal. */
function CatalogueMatch({ medicine }: { medicine: CatalogueMatchMedicine }) {
  const rows: Array<[string, string]> = [
    ['Name', medicine.productName],
    ['Strength', medicine.strength ?? 'Not recorded'],
    ['Dosage form', medicine.dosageForm ?? 'Not recorded'],
    ['Registration', medicine.drapRegistrationNumber ?? 'Not recorded'],
    ['Prescription only', medicine.rx ? 'Yes' : 'No'],
    ['Controlled', medicine.controlled ? 'Yes' : 'No'],
  ];
  return (
    <section
      aria-label="Catalog medicine this updates"
      className="min-w-0 space-y-2 rounded-sm border border-border-subtle p-3"
    >
      <h4 className="text-sm font-semibold text-text-strong">Catalog medicine this updates</h4>
      <dl className="grid min-w-0 gap-2 sm:grid-cols-3">
        {rows.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="font-mono text-xs uppercase text-text-muted">{label}</dt>
            <dd className="mt-1 break-words text-sm text-text-body">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-text-muted">
        Confirming keeps this name. A different name, strength or form is refused: reject the row or
        correct the medicine first. A stated flag can raise this medicine to prescription-only or
        controlled, never lower it.
      </p>
    </section>
  );
}

const CATALOGUE_REVIEW_DENIED =
  'Confirming connector proposals needs the “Approve medicine catalog changes” permission granted to your role by name. Wildcard grants such as * or pharmacy:* do not include it.';

export function MedicineReferenceWorkbench({ health }: { health: ConnectorHealth[] }) {
  const [source, setSource] = useState<ReferenceSource>('manual-file');
  const [parsed, setParsed] = useState<ParsedFile | null>(null);
  const [mapping, setMapping] = useState<ManualMappingTemplate>({});
  const [batchId, setBatchId] = useState('');
  const [preview, setPreview] = useState<NormalizedMedicineReferenceRow[]>([]);
  const [upload, setUpload] = useState<ChunkedUpload | null>(null);
  const [uploadingPart, setUploadingPart] = useState<number | null>(null);
  const confirming = usePendingKeys();
  const reviewing = usePendingKeys();
  const publishing = usePendingKeys();
  const utils = trpc.useUtils();
  const [soloReviewPin, setSoloReviewPin] = useState('');
  // DEV-961: the owner's own approval follows the "Authenticator for approvals" setting.
  const ownApproval = useOwnerSelfApprovalCopy();
  // DEV-1004: the same treatment as the catalogue queue (DEV-976). The PIN box shows only when
  // the server's rule lets this member approve with their own PIN; otherwise the screen names
  // who else can approve. Both come from the rules the review decision applies.
  const queueAccess = trpc.pharmacyMedicine.catalogueQueueAccess.useQuery(undefined, {
    retry: false,
  });
  const canDecide = queueAccess.data?.canDecide === true;
  const ownerPinApproval = queueAccess.data?.ownerPinApproval === true;
  const selfApproval = trpc.pharmacyMedicine.catalogueSelfApproval.useQuery(undefined, {
    enabled: canDecide,
    retry: false,
  });
  const showSoloPin = canDecide && (ownerPinApproval || selfApproval.data?.canSelfApprove === true);
  const candidates = trpc.pharmacyMedicine.referenceCandidates.useQuery(undefined, {
    retry: false,
  });
  // Connector proposals require a review grant even when a solo owner can approve catalog edits.
  const canReviewProposals =
    !queueAccess.error && canDecide && queueAccess.data?.ownerPinApproval === false;
  const proposals = trpc.pharmacyMedicine.referenceConnectorProposals.useQuery(undefined, {
    enabled: canReviewProposals,
    retry: false,
  });
  // Disabling the query can leave the previous reviewer's rows in the cache.
  const visibleProposals =
    canReviewProposals && !proposals.error && !proposals.isPending ? proposals.data : undefined;
  const decideProposal = trpc.pharmacyMedicine.decideReferenceConnectorProposal.useMutation({
    onSuccess: async () => {
      setSoloReviewPin('');
      toast.success('Reference proposal confirmed. Review its assertions before publication.');
      await refreshQueues();
    },
    onError: (error) => {
      setSoloReviewPin('');
      toast.error(<PinAwareMessage message={error.message} />);
    },
  });
  const importBatch = trpc.pharmacyMedicine.runReferenceConnectorNow.useMutation();
  const review = trpc.pharmacyMedicine.recordReviewDecision.useMutation({
    onSuccess: async () => {
      setSoloReviewPin('');
      toast.success('Review decision recorded.');
      await utils.pharmacyMedicine.referenceCandidates.invalidate();
    },
    onError: (error) => {
      setSoloReviewPin('');
      toast.error(<PinAwareMessage message={error.message} />);
    },
  });
  const publish = trpc.pharmacyMedicine.publishAssertions.useMutation({
    onSuccess: async () => {
      toast.success(
        'Published in a reversible batch with its default pack. Attach the pack barcode under Packs for receiving.'
      );
      await utils.pharmacyMedicine.referenceCandidates.invalidate();
    },
    onError: (error) => toast.error(error.message),
  });

  // Invalidate rather than refetch so every cached view of both queues (including one that
  // previously failed or has not loaded yet) reloads after an import or a decision.
  async function refreshQueues() {
    await Promise.all([
      utils.pharmacyMedicine.referenceConnectorProposals.invalidate(),
      utils.pharmacyMedicine.referenceCandidates.invalidate(),
    ]);
  }

  async function chooseFile(file: File | undefined) {
    if (!file) return;
    try {
      const next = await parseFile(file);
      if (!next.headers.length || !next.rows.length) throw new Error('The file has no data rows.');
      setParsed(next);
      setMapping(
        source === DRAP_REGISTRY_CONNECTOR_ID
          ? drapRegistryMapping(next.headers)
          : guessedMapping(next.headers)
      );
      setBatchId(browserUuid());
      setPreview([]);
      setUpload(null);
    } catch (error) {
      setParsed(null);
      setUpload(null);
      toast.error(error instanceof Error ? error.message : 'The file could not be read.');
    }
  }

  async function normalizePreview() {
    if (!parsed) return;
    const connector =
      source === DRAP_REGISTRY_CONNECTOR_ID
        ? new DrapRegistryFileConnector()
        : new ManualFileConnector();
    const result = await connector.fetch({
      batchId,
      fileName: parsed.name,
      rows: parsed.rows,
      mapping,
    });
    setPreview(result.rows);
    setUpload(null);
  }

  async function sendChunks(state: ChunkedUpload) {
    const totals = { proposed: 0, applied: 0, rejected: 0, unchanged: 0 };
    let index = state.nextIndex;
    try {
      for (; index < state.chunks.length; index += 1) {
        const chunk = state.chunks[index]!;
        setUploadingPart(chunk.part);
        let result: Awaited<ReturnType<typeof importBatch.mutateAsync>> | undefined;
        for (let call = 0; call < MAX_CALLS_PER_PART; call += 1) {
          result = await importBatch.mutateAsync({
            connectorId: state.source,
            batchId: chunk.batchId,
            fileName: state.fileName,
            rows: chunk.rows,
          });
          totals.proposed += result.proposalRows;
          if (result.status !== 'RUNNING') break;
        }
        if (!result || result.status !== 'COMPLETED') {
          throw new Error(`Part ${chunk.part} did not finish processing.`);
        }
        if (result.noOp) totals.unchanged += result.rowsSkipped;
        else {
          totals.applied += result.rowsApplied;
          totals.rejected += result.rowsRejected;
          totals.unchanged += result.rowsSkipped;
        }
        setUpload({ ...state, nextIndex: index + 1, failure: null });
      }
      toast.success(
        `${totals.proposed} rows proposed; ${totals.applied} rows had descriptive fields applied; ${totals.rejected} rejected; ${totals.unchanged} unchanged.`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The upload failed.';
      const part = state.chunks[index]?.part ?? index + 1;
      setUpload({
        ...state,
        nextIndex: index,
        failure: `Part ${part} of ${state.chunks.length} failed: ${message}`,
      });
      toast.error(message);
    } finally {
      setUploadingPart(null);
      await refreshQueues();
    }
  }

  function startUpload() {
    if (!parsed) return;
    let chunks: ReferenceUploadChunk[];
    try {
      chunks = chunkReferenceRows(batchId.trim(), preview);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'The file could not be split.');
      return;
    }
    if (chunks.length > 1) {
      const seen = new Set<string>();
      const duplicate = preview.find((row) => seen.size === seen.add(row.rowSourceKey).size);
      if (duplicate) {
        toast.error(
          `Row source key ${duplicate.rowSourceKey} appears more than once. Keys must be unique across a file uploaded in parts.`
        );
        return;
      }
    }
    const state: ChunkedUpload = {
      source,
      fileName: parsed.name,
      chunks,
      nextIndex: 0,
      failure: null,
    };
    setUpload(state);
    void sendChunks(state);
  }

  const uploading = uploadingPart !== null;
  const uploadComplete = upload !== null && upload.nextIndex >= upload.chunks.length;

  return (
    <div className="space-y-6">
      {showSoloPin ? (
        <div className="max-w-sm space-y-2 text-sm text-text-body">
          <label className="block space-y-2">
            <span>{ownApproval.referenceLabel}</span>
            <input
              className="min-h-11 w-full rounded-sm border border-border bg-surface-card px-3 focus-visible:outline-ring"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={64}
              aria-describedby="reference-solo-pin-help"
              value={soloReviewPin}
              onChange={(event) => setSoloReviewPin(event.target.value)}
            />
          </label>
          <p id="reference-solo-pin-help" className="text-text-muted">
            {ownerPinApproval
              ? ownApproval.ownerFallbackReason
              : ownApproval.referenceOwnRowsReason}
          </p>
        </div>
      ) : canDecide && selfApproval.data ? (
        <p role="note" className="max-w-2xl text-sm text-text-body">
          Rows you imported or edited yourself need another reviewer.{' '}
          {askReviewers(selfApproval.data.reviewers)}
        </p>
      ) : null}
      <section aria-label="Connector health" className="grid gap-3 md:grid-cols-3">
        {health.map((connector) => (
          <SectionCard key={connector.id} title={connector.label} titleLevel={2}>
            <StatusPill
              status={connector.status}
              tone={connector.enabled ? 'success' : 'neutral'}
            />
            <p className="mt-3 text-sm leading-6 text-text-muted">{connector.detail}</p>
          </SectionCard>
        ))}
      </section>

      <SectionCard
        eyebrow="MED-06 / controlled intake"
        title="Upload reference rows"
        titleLevel={2}
      >
        <fieldset className="mb-4 min-w-0">
          <legend className="text-sm font-medium text-text-body">Reference source</legend>
          <div className="mt-2 flex flex-wrap gap-2">
            {(
              [
                ['manual-file', 'Manual CSV / Excel'],
                [DRAP_REGISTRY_CONNECTOR_ID, `Official ${DRAP_REGISTRY_LABEL}`],
              ] as const
            ).map(([value, label]) => (
              <label
                key={value}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-sm border border-border-default bg-surface-raised px-3 text-sm focus-within:ring-2 focus-within:ring-ring"
              >
                <input
                  type="radio"
                  name="reference-source"
                  value={value}
                  checked={source === value}
                  disabled={uploadingPart !== null}
                  onChange={() => {
                    setSource(value);
                    if (parsed)
                      setMapping(
                        value === DRAP_REGISTRY_CONNECTOR_ID
                          ? drapRegistryMapping(parsed.headers)
                          : guessedMapping(parsed.headers)
                      );
                    setPreview([]);
                    setUpload(null);
                  }}
                />
                {label}
              </label>
            ))}
          </div>
          {source === DRAP_REGISTRY_CONNECTOR_ID ? (
            <p className="mt-2 text-xs text-text-muted">
              Upload the DRAP registered-products export. Columns are matched automatically and rows
              pre-fill names, strength, form and Rx or controlled flags as official regulator data.
              Rows matching a registration number already in the catalog become update proposals.
              Nothing is saved until a pharmacist confirms it, and prices are never changed.
            </p>
          ) : null}
        </fieldset>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[minmax(0,1fr)_auto]">
          <label className="block min-w-0 text-sm font-medium text-text-body">
            CSV or Excel workbook
            <span className="mt-1 flex min-h-11 items-center gap-3 rounded-sm border border-border-default bg-surface-raised px-3 focus-within:ring-2 focus-within:ring-ring">
              <FileSpreadsheet className="size-4 text-text-muted" aria-hidden="true" />
              <input
                className="min-w-0 flex-1 text-sm file:mr-3 file:border-0 file:bg-transparent file:font-semibold"
                type="file"
                accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                onChange={(event) => void chooseFile(event.target.files?.[0])}
              />
            </span>
          </label>
          <Button
            className="min-h-11 self-end"
            type="button"
            variant="outline"
            onClick={downloadTemplate}
          >
            <Download data-icon="inline-start" /> Mapping template
          </Button>
        </div>

        {parsed ? (
          <div className="mt-5 space-y-5 border-t border-border-subtle pt-5">
            <label className="block max-w-xl text-sm font-medium text-text-body">
              Batch ID
              <input
                className="mt-1 min-h-11 w-full rounded-sm border border-border-default bg-surface-raised px-3 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                value={batchId}
                onChange={(event) => {
                  setBatchId(event.target.value);
                  setUpload(null);
                }}
                required
              />
            </label>
            <div>
              <h3 className="text-sm font-semibold text-text-strong">Column mapping</h3>
              <p className="mt-1 text-xs text-text-muted">
                Strength, dosage form, and pack have no defaults. Dosage form and pack must be
                present. A manual import without strength or registration number can still be
                published and sold; those values are recorded as not recorded. Pack must state a
                unit count, such as 10 tablets or 3 x 10; publishing creates that pack size.
              </p>
              <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
                {[
                  ...MEDICINE_REFERENCE_FIELDS,
                  'rowSourceKey' as const,
                  'targetMedicineId' as const,
                ].map((field) => (
                  <label key={field} className="text-xs font-medium text-text-body">
                    {field}
                    <StudioSelect
                      className="mt-1 min-h-11 w-full rounded-sm border border-border-default bg-surface-raised px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      value={mapping[field] ?? ''}
                      onChange={(event) => {
                        setMapping((current) => ({
                          ...current,
                          [field]: event.target.value || undefined,
                        }));
                        setUpload(null);
                      }}
                    >
                      <option value="">Not supplied</option>
                      {parsed.headers.map((header) => (
                        <option key={header} value={header}>
                          {header}
                        </option>
                      ))}
                    </StudioSelect>
                  </label>
                ))}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                className="min-h-11"
                type="button"
                variant="secondary"
                disabled={uploading}
                onClick={() => void normalizePreview()}
              >
                Preview normalized rows
              </Button>
              <Button
                className="min-h-11"
                type="button"
                disabled={!preview.length || !batchId.trim() || uploading}
                onClick={startUpload}
              >
                {uploading ? (
                  <Loader2 className="animate-spin" data-icon="inline-start" />
                ) : (
                  <Upload data-icon="inline-start" />
                )}
                Run {preview.length || ''} rows now
              </Button>
              {upload?.failure && !uploading ? (
                <Button
                  className="min-h-11"
                  type="button"
                  variant="outline"
                  onClick={() => void sendChunks({ ...upload, failure: null })}
                >
                  Resume from part {upload.chunks[upload.nextIndex]?.part ?? upload.nextIndex + 1}
                </Button>
              ) : null}
            </div>
            {uploading && upload ? (
              <p role="status" className="text-sm text-text-muted">
                Uploading part {uploadingPart} of {upload.chunks.length}
              </p>
            ) : null}
            {upload?.failure && !uploading ? (
              <p role="alert" className="text-sm text-destructive">
                {upload.failure} Parts already uploaded will not be sent again.
              </p>
            ) : null}
            {upload && uploadComplete && upload.chunks.length > 1 ? (
              <p role="status" className="text-sm text-text-muted">
                All {upload.chunks.length} parts uploaded.
              </p>
            ) : null}
          </div>
        ) : (
          <p className="mt-5 rounded-md bg-surface-sunken px-4 py-5 text-sm text-text-muted">
            Choose a file to map its columns. Nothing is imported until you preview and confirm.
          </p>
        )}

        <ReferencePreview preview={preview} />
      </SectionCard>

      <SectionCard
        title="Connector proposals"
        titleLevel={2}
        role="region"
        aria-label="Connector proposals"
      >
        {queueAccess.error ? (
          <div role="alert" className="space-y-3 text-sm text-destructive">
            <p>Could not check your permission to review connector proposals.</p>
            <Button variant="outline" size="touch" onClick={() => void queueAccess.refetch()}>
              Retry access check
            </Button>
          </div>
        ) : !queueAccess.data ? (
          <p role="status" className="text-sm text-text-muted">
            Checking access to connector proposals…
          </p>
        ) : !canReviewProposals ? (
          <p role="note" className="text-sm text-text-muted">
            {CATALOGUE_REVIEW_DENIED}
          </p>
        ) : (
          <p className="mb-4 text-sm text-text-muted">
            Confirm the imported reference values to create a reviewable draft. Confirmation does
            not make a medicine saleable.
          </p>
        )}
        {canReviewProposals && proposals.isPending ? (
          <p role="status" className="text-sm text-text-muted">
            Loading reference proposals…
          </p>
        ) : null}
        {canReviewProposals && proposals.error ? (
          <div role="alert" className="space-y-3 text-sm text-destructive">
            <p>
              {proposals.error.data?.code === 'FORBIDDEN'
                ? CATALOGUE_REVIEW_DENIED
                : proposals.error.message}
            </p>
            <Button variant="outline" onClick={() => void proposals.refetch()}>
              Retry proposals
            </Button>
          </div>
        ) : null}
        {visibleProposals?.length === 0 ? (
          <p className="text-sm text-text-muted">No reference proposals await confirmation.</p>
        ) : null}
        {visibleProposals && decideProposal.error ? (
          <p role="alert" className="mb-3 text-sm text-destructive">
            {decideProposal.error.message}
          </p>
        ) : null}
        <div className="space-y-4">
          {visibleProposals?.map((proposal) => {
            const values = referenceProposalValues(proposal.payload);
            const name =
              values.productName ?? proposal.targetMedicine?.productName ?? 'Reference update';
            const isConfirming = confirming.has(proposal.id);
            const sourceLabel = referenceProposalSourceLabel(proposal.payload);
            return (
              <article
                key={proposal.id}
                className="min-w-0 space-y-4 rounded-md border border-border-subtle p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="font-semibold text-text-strong">{name}</h3>
                    {sourceLabel ? (
                      <p className="mt-1 text-xs text-text-muted">
                        Source: {sourceLabel}
                        {proposal.targetMedicine || proposal.catalogueMatch
                          ? ' · updates an existing medicine'
                          : ''}
                      </p>
                    ) : null}
                  </div>
                  <StatusPill status="Pending confirmation" tone="warning" />
                </div>
                <dl className="grid min-w-0 gap-3 sm:grid-cols-2">
                  {Object.entries(values).map(([field, value]) => (
                    <div key={field} className="min-w-0 rounded-sm bg-surface-sunken p-3">
                      <dt className="font-mono text-xs uppercase text-text-muted">
                        {field.replace(/([a-z])([A-Z])/g, '$1 $2')}
                      </dt>
                      <dd className="mt-1 break-words text-sm text-text-body">{value}</dd>
                    </div>
                  ))}
                </dl>
                {proposal.catalogueMatch ? (
                  <CatalogueMatch medicine={proposal.catalogueMatch} />
                ) : null}
                <Button
                  className="min-h-11"
                  disabled={isConfirming}
                  onClick={() =>
                    void confirming.run(proposal.id, () =>
                      decideProposal.mutateAsync({
                        proposalId: proposal.id,
                        decision: 'CONFIRM',
                        soloPin: soloReviewPin || undefined,
                      })
                    )
                  }
                >
                  {isConfirming ? 'Confirming…' : 'Confirm reference proposal'}
                </Button>
              </article>
            );
          })}
        </div>
      </SectionCard>

      <SectionCard
        eyebrow="MED-03 / MED-04 / MED-05"
        title="Reference review workbench"
        titleLevel={2}
      >
        {candidates.isPending ? (
          <p className="flex items-center gap-2 text-sm text-text-muted">
            <Loader2 className="size-4 animate-spin" /> Loading review candidates…
          </p>
        ) : null}
        {candidates.isError ? (
          <div role="alert" className="rounded-md bg-destructive/10 p-4 text-sm text-destructive">
            The workbench is unavailable or you do not have catalog administration permission. No
            data was changed.
          </div>
        ) : null}
        {candidates.data?.length === 0 ? (
          <p className="rounded-md bg-surface-sunken p-5 text-sm text-text-muted">
            No confirmed reference rows await publication. Upload a manual batch above; regulated
            changes remain proposals until a pharmacist confirms them.
          </p>
        ) : null}
        <div className="space-y-4">
          {candidates.data?.map((candidate) => {
            const reviewAssertionIds = candidate.provenance
              .filter((item) => item.status === 'UNREVIEWED')
              .map((item) => item.id);
            const publishAssertionIds = candidate.provenance
              .filter((item) => item.status === 'ACCEPTED' || item.status === 'CORRECTED')
              .map((item) => item.id);
            const referenceState = candidate.saleable
              ? {
                  detail: 'Reviewed and saleable',
                  label: 'Saleable',
                  tone: 'success' as const,
                }
              : reviewAssertionIds.length
                ? {
                    detail: 'Non-saleable until reviewed and completed',
                    label: 'In review',
                    tone: 'warning' as const,
                  }
                : {
                    detail: 'Reviewed and awaiting publication',
                    label: 'Reviewed',
                    tone: 'info' as const,
                  };
            const isReviewing = reviewing.has(candidate.id);
            const isPublishing = publishing.has(candidate.id);
            const reviewNoteId = `reference-review-note-${candidate.id}`;
            const publishNoteId = `reference-publish-note-${candidate.id}`;
            return (
              <article key={candidate.id} className="rounded-md border border-border-subtle p-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div>
                    <h3 className="font-semibold text-text-strong">{candidate.productName}</h3>
                    <p className="mt-1 text-xs text-text-muted">
                      {referenceState.detail} · {candidate.id}
                    </p>
                  </div>
                  <StatusPill status={referenceState.label} tone={referenceState.tone} />
                </div>
                {notRecordedFields(candidate).length ? (
                  <p className="mt-3 text-sm text-text-muted">
                    {notRecordedFields(candidate).join(' · ')}
                  </p>
                ) : null}
                <dl className="mt-4 grid gap-2 md:grid-cols-2 xl:grid-cols-3">
                  {candidate.provenance.map((assertion) => {
                    const envelope = assertionEnvelope(assertion.assertedValue);
                    return (
                      <div key={assertion.id} className="rounded-sm bg-surface-sunken p-3">
                        <dt className="font-mono text-xs uppercase tracking-wide text-text-muted">
                          {assertion.field}
                        </dt>
                        <dd className="mt-1 text-sm text-text-body">
                          {String(envelope?.value ?? '—')}
                        </dd>
                        <dd className="mt-2 text-xs text-text-muted">
                          Batch {String(envelope?.batchId ?? '—')} · row{' '}
                          {String(envelope?.rowSourceKey ?? '—')}
                        </dd>
                        <dd className="mt-1 text-xs text-text-muted">
                          Rights: {String(envelope?.rights?.acquisition ?? 'Not recorded')}
                        </dd>
                      </div>
                    );
                  })}
                </dl>
                <div className="mt-4 flex flex-wrap gap-2">
                  {(['ACCEPT', 'REJECT', 'DEFER'] as const).map((action) => (
                    <Button
                      key={action}
                      size="touch"
                      variant={action === 'REJECT' ? 'destructive' : 'outline'}
                      disabled={!reviewAssertionIds.length || isReviewing}
                      aria-describedby={reviewAssertionIds.length ? undefined : reviewNoteId}
                      onClick={() =>
                        void reviewing.run(candidate.id, () =>
                          review.mutateAsync({
                            duplicateKey: `reference:${candidate.id}`,
                            action,
                            soloPin: soloReviewPin || undefined,
                            medicineIds: [candidate.id],
                            payload: { assertionIds: reviewAssertionIds },
                          })
                        )
                      }
                    >
                      {action.toLowerCase()}
                    </Button>
                  ))}
                  <Button
                    className="sm:ml-auto"
                    size="touch"
                    disabled={!publishAssertionIds.length || isPublishing}
                    aria-describedby={publishAssertionIds.length ? undefined : publishNoteId}
                    onClick={() =>
                      void publishing.run(candidate.id, () =>
                        publish.mutateAsync({ assertionIds: publishAssertionIds })
                      )
                    }
                  >
                    {isPublishing ? 'Publishing…' : 'Publish assertions'}
                  </Button>
                </div>
                {!reviewAssertionIds.length || !publishAssertionIds.length ? (
                  <div className="mt-2 space-y-1 text-xs text-text-muted">
                    {!reviewAssertionIds.length ? (
                      <p id={reviewNoteId}>
                        Accept, reject, and defer apply to unreviewed assertions. Every assertion on
                        this candidate already has a review decision.
                      </p>
                    ) : null}
                    {!publishAssertionIds.length ? (
                      <p id={publishNoteId}>
                        Publish becomes available after at least one assertion is accepted.
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      </SectionCard>
      <MedicinePackSetup />
    </div>
  );
}

const ReferencePreview = memo(function ReferencePreview({
  preview,
}: {
  preview: NormalizedMedicineReferenceRow[];
}) {
  return preview.length ? (
    <div
      role="region"
      aria-label="Medicine reference preview"
      tabIndex={0}
      className="mt-5 overflow-x-auto rounded-md border border-border-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <table className="w-full min-w-[780px] text-left text-sm">
        <thead className="bg-surface-sunken font-mono text-xs uppercase tracking-wide text-text-muted">
          <tr>
            <th className="px-3 py-3">Source row</th>
            <th className="px-3 py-3">Product</th>
            <th className="px-3 py-3">Strength</th>
            <th className="px-3 py-3">Form</th>
            <th className="px-3 py-3">Pack</th>
            <th className="px-3 py-3">State</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border-subtle">
          {preview.slice(0, PREVIEW_DISPLAY_ROWS).map((row) => (
            <tr key={row.rowSourceKey} className="hover:bg-surface-sunken/60">
              <td className="px-3 py-3 font-mono text-xs">{row.rowSourceKey}</td>
              <td className="px-3 py-3">{row.values.productName ?? 'Missing'}</td>
              <td className="px-3 py-3">
                {row.values.strength ??
                  (row.blockingIssues.includes('MISSING_STRENGTH')
                    ? 'Missing'
                    : STRENGTH_NOT_RECORDED)}
              </td>
              <td className="px-3 py-3">{row.values.dosageForm ?? 'Missing'}</td>
              <td className="px-3 py-3">{row.values.pack ?? 'Missing'}</td>
              <td className="px-3 py-3">
                <StatusPill
                  status={row.blockingIssues.length ? 'Blocked' : 'Ready'}
                  tone={row.blockingIssues.length ? 'danger' : 'success'}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {preview.length > PREVIEW_DISPLAY_ROWS ? (
        <p className="border-t border-border-subtle px-3 py-3 text-xs text-text-muted">
          Showing the first {PREVIEW_DISPLAY_ROWS} of {preview.length} rows. All rows are uploaded
          in parts of {REFERENCE_BATCH_MAX_ROWS}.
        </p>
      ) : null}
    </div>
  ) : null;
});
