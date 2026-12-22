'use client';

import { SelectField as StudioSelect } from '@/components/ui/select-field';

import { ReviewerApprovedImport, ProposedImport } from './proposed-import';
import { useState } from 'react';
import { trpc } from '@/lib/trpc';
import { formatMinor } from '@/lib/pharmacy/receipt-number';
import { PinAwareMessage } from '@/components/pharmacy/pin-aware-message';
import { useOwnerSelfApprovalCopy } from '@/components/pharmacy/own-approval-copy';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { Input } from '@/components/ui/input';
import { StatusPill } from '@/components/ui/status-pill';

const editLabels: Record<string, string> = {
  productName: 'Product name',
  wholePackOnly: 'Counter pack rule',
  brandName: 'Brand',
  manufacturer: 'Manufacturer',
  retailPriceMinor: 'Retail price',
  retailCategory: 'Retail category',
  marketingAuthorizationHolder: 'Marketing authorization holder',
  drapRegistrationNumber: 'Registration number',
  drapRegistrationStatus: 'Registration status',
  rx: 'Prescription required',
  otc: 'Over the counter',
  restricted: 'Restricted',
  controlled: 'Controlled',
  highAlert: 'High alert',
  lasa: 'Look alike / sound alike',
  coldChain: 'Cold chain',
  minimumStorageTemperatureC: 'Minimum storage temperature',
  maximumStorageTemperatureC: 'Maximum storage temperature',
  code: 'Barcode',
  type: 'Type',
  level: 'Pack type',
  unitsPerParent: 'Individual units per pack',
  effectiveFrom: 'Effective from',
  batchReference: 'Batch reference',
  printedMrpMinor: 'Printed MRP',
  roundingIncrementMinor: 'Rounding increment',
  mrpMinor: 'MRP',
  sellingPriceMinor: 'Selling price',
  value: 'Alias',
  name: 'Ingredient',
  fileName: 'File',
  uploadedAt: 'Uploaded',
  medicines: 'Medicines to create',
  reorderBranch: 'Reorder levels set at',
};
/** Catalogue prices are stored in paisa; the person approving reads them in rupees. */
const RUPEE_FIELDS = new Set([
  'retailPriceMinor',
  'printedMrpMinor',
  'roundingIncrementMinor',
  'mrpMinor',
  'sellingPriceMinor',
]);
/** Checked on the server only; a file hash or branch id means nothing to the person approving. */
const HIDDEN_FIELDS = new Set(['sourceSha256', 'reorderBranchId']);
const operationLabels: Record<string, string> = {
  UPDATE_MEDICINE: 'Product details',
  setPackPrice: 'Set pack price',
  createIngredient: 'Add ingredient',
  createPackLevel: 'Add pack',
  revisePackLevel: 'Revise pack',
  recordPrintedMrp: 'Record printed MRP',
  addBarcode: 'Add barcode',
  setPackBarcode: 'Attach pack barcode',
  addAlias: 'Add alias',
  createStagedMedicines: 'Create medicines from an imported file',
};

function packRule(wholePackOnly: boolean) {
  return wholePackOnly ? 'Whole packs only' : 'Allow loose units when eligible';
}

function displayChange(field: string, value: unknown): string {
  // A pack price without a selling price sells at the MRP.
  if (value === null && field === 'reorderBranch') return 'Not set from this file';
  if (value === null) return field === 'sellingPriceMinor' ? 'Sell at MRP' : 'Clear value';
  if (typeof value === 'boolean' && field === 'wholePackOnly') return packRule(value);
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (
    (field === 'minimumStorageTemperatureC' || field === 'maximumStorageTemperatureC') &&
    typeof value === 'number'
  )
    return `${value} °C`;
  if (RUPEE_FIELDS.has(field) && typeof value === 'number' && Number.isSafeInteger(value))
    return `Rs ${formatMinor(value)}`;
  if ((field === 'effectiveFrom' || field === 'uploadedAt') && typeof value === 'string') {
    const date = new Date(value);
    if (Number.isFinite(date.getTime()))
      return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
        date
      );
  }
  return typeof value === 'object' ? (JSON.stringify(value) ?? '—') : String(value);
}

function decisionMessage(result?: { status: string; staleEdits?: number }): string {
  if (!result) return '';
  if (result.status !== 'APPROVED') return 'Edit rejected.';
  const stale = result.staleEdits ?? 0;
  if (!stale) return 'Edit approved.';
  return stale === 1
    ? 'Edit approved. 1 other pending edit on this item is now out of date and must be rejected and resubmitted.'
    : `Edit approved. ${stale} other pending edits on this item are now out of date and must be rejected and resubmitted.`;
}

/** How the signed-in member may approve one pending edit (DEV-976). */
type ApprovalMode = 'DIRECT' | 'PIN' | 'OTHER_REVIEWER' | 'CHECKING';

const MAX_NAMED_REVIEWERS = 5;

/** "Ask Ayesha Khan or Bilal Ahmed to approve this." — names only, from the server. */
export function askReviewers(names: readonly string[]): string {
  if (!names.length)
    return 'Nobody else can approve it yet. Give another member the catalog review permission, then ask them to approve this.';
  const shown = names.slice(0, MAX_NAMED_REVIEWERS);
  const rest = names.length - shown.length;
  const list = new Intl.ListFormat('en', { type: 'disjunction' }).format(
    rest ? [...shown, rest === 1 ? '1 other reviewer' : `${rest} other reviewers`] : shown
  );
  return `Ask ${list} to approve this.`;
}

export function CatalogueApprovalQueue({ reviewerView = false }: { reviewerView?: boolean } = {}) {
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [pin, setPin] = useState('');
  const [query, setQuery] = useState('');
  const [productName, setProductName] = useState('');
  const [wholePackOnly, setWholePackOnly] = useState<boolean>();
  const [decisionNotice, setDecisionNotice] = useState('');
  // DEV-961: the owner's own approval follows the "Authenticator for approvals" setting.
  const ownApproval = useOwnerSelfApprovalCopy();
  const access = trpc.pharmacyMedicine.catalogueQueueAccess.useQuery(undefined, {
    retry: false,
  });
  // A failed refresh can retain cached permissions. Keep the form mounted during
  // ordinary background refreshes, but only a successful access result admits it.
  const permission = access.isPending || access.error ? undefined : access.data;
  const canEdit = permission?.canEdit === true;
  // The solo owner fallback allows decisions. That owner reads the queue as an editor.
  const canRead =
    canEdit || (permission?.canDecide === true && permission?.ownerPinApproval === false);
  const canDecide = canRead && permission?.canDecide === true;
  const ownerPinApproval = permission?.ownerPinApproval === true;
  const search = trpc.pharmacyMedicine.search.useQuery(
    { query: query || ' ', limit: 25 },
    { enabled: canEdit && query.trim().length > 1, retry: false }
  );
  const [selection, setSelection] = useState<NonNullable<typeof search.data>[number]>();
  function selectItem(id: string) {
    setSelection(search.data?.find((item) => item.id === id));
    setProductName('');
    setWholePackOnly(undefined);
  }
  const medicineId = selection?.id ?? '';
  const current = search.data?.find((item) => item.id === medicineId);
  const stale =
    selection &&
    (!current ||
      current.updatedAt.valueOf() !== selection.updatedAt.valueOf() ||
      current.wholePackOnly !== selection.wholePackOnly);
  const utils = trpc.useUtils();
  const queue = trpc.pharmacyMedicine.catalogueEdits.useQuery(undefined, {
    enabled: canRead,
    retry: false,
  });
  // DEV-976: whether this member may approve their own edits, and who else can, decided on the
  // server by the same rule as the approval itself.
  const selfApproval = trpc.pharmacyMedicine.catalogueSelfApproval.useQuery(undefined, {
    enabled: canDecide,
    retry: false,
  });
  const approvalMode = (ownEdit: boolean | undefined): ApprovalMode => {
    if (!ownEdit) return ownerPinApproval ? 'PIN' : 'DIRECT';
    if (!selfApproval.data) return 'CHECKING';
    return selfApproval.data.canSelfApprove ? 'PIN' : 'OTHER_REVIEWER';
  };
  const pinEdits = (queue.data ?? []).filter(
    (edit) => !edit.stale && approvalMode(edit.ownEdit) === 'PIN'
  );
  const showPin = canDecide && pinEdits.length > 0;
  const pinReason = pinEdits.some((edit) => edit.ownEdit)
    ? ownApproval.ownEditReason
    : ownApproval.ownerFallbackReason;
  const decide = trpc.pharmacyMedicine.decideCatalogueEdit.useMutation({
    onMutate: ({ editId }) => queue.data?.find((edit) => edit.id === editId)?.operation,
    onSuccess: async (result, _input, operation) => {
      setPin('');
      setDecisionNotice(decisionMessage(result));
      if (reviewerView && result?.status === 'APPROVED' && operation === 'createStagedMedicines') {
        const url = new URL(window.location.href);
        url.searchParams.set('approvedImport', result.id);
        window.history.replaceState(null, '', url);
      }
      if (result?.status === 'APPROVED' && operation === 'UPDATE_MEDICINE') {
        await utils.pharmacyMedicine.search.invalidate();
      }
      await utils.pharmacyMedicine.catalogueEdits.invalidate();
    },
    onError: () => {
      setPin('');
      setDecisionNotice('');
      // A refused approval may mean the item changed; refresh so stale edits show.
      void utils.pharmacyMedicine.catalogueEdits.invalidate();
      // DEV-976: or that who can review changed since the screen loaded.
      void utils.pharmacyMedicine.catalogueSelfApproval.invalidate();
    },
  });
  const propose = trpc.pharmacyMedicine.proposeCatalogueEdit.useMutation({
    onSuccess: async () => {
      selectItem('');
      await utils.pharmacyMedicine.catalogueEdits.invalidate();
    },
  });
  const pendingRule = queue.data?.some(
    (edit) =>
      edit.medicineId === medicineId &&
      edit.operation === 'UPDATE_MEDICINE' &&
      !edit.stale &&
      !!edit.changes &&
      typeof edit.changes === 'object' &&
      'wholePackOnly' in edit.changes
  );
  const reviewingItem =
    decide.isPending &&
    queue.data?.some(
      (edit) => edit.id === decide.variables?.editId && edit.medicineId === medicineId
    );
  const busy = search.isFetching || !!search.error || propose.isPending;
  const checkingRule = queue.isPending || queue.isFetching || !!queue.error || pendingRule;
  const canSubmit =
    !!current &&
    !stale &&
    !busy &&
    !reviewingItem &&
    (wholePackOnly === undefined
      ? !!productName.trim()
      : !checkingRule && wholePackOnly !== current.wholePackOnly);
  // A disabled query may still hold previous results or remain pending indefinitely.
  if (!canRead || queue.error) {
    const request = canRead ? queue : access;
    return (
      <SectionCard title="Catalog edits awaiting approval" titleLevel={2}>
        {request.error ? (
          <>
            <p role="alert" className="mb-2 text-destructive">
              {request.error.message}
            </p>
            <Button
              type="button"
              size="touch"
              variant="outline"
              disabled={request.isFetching}
              onClick={() => void request.refetch()}
            >
              Try again
            </Button>
          </>
        ) : access.isPending ? (
          <p role="status" className="text-sm text-text-muted">
            Checking catalog permission…
          </p>
        ) : (
          <p className="text-sm text-text-muted">
            Your role cannot open the catalog queue. Ask a catalog editor to submit the change or a
            catalog reviewer to decide it.
          </p>
        )}
      </SectionCard>
    );
  }
  return (
    <SectionCard title="Catalog edits awaiting approval" titleLevel={2}>
      <p className="mb-4 text-sm text-text-muted">{ownApproval.catalogueIntro}</p>
      {canEdit && !canDecide ? (
        <p role="note" className="mb-4 text-sm">
          {access.data?.isOwner
            ? 'Another member holds the catalog review permission, so they approve or reject these edits. To decide them yourself, give your own role that permission.'
            : 'You can submit edits, but approving or rejecting them needs the catalog review permission. Ask the owner to give you the Pharmacist role or that permission.'}
        </p>
      ) : null}
      {canEdit ? (
        <form
          className="mb-6 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmit) return;
            propose.mutate({
              medicineId,
              changes: {
                ...(productName.trim() ? { productName } : {}),
                ...(wholePackOnly === undefined ? {} : { wholePackOnly }),
              },
            });
          }}
        >
          <label className="block max-w-sm space-y-2 text-sm">
            <span>Find catalog item to edit</span>
            <Input
              className="min-h-11"
              value={query}
              disabled={propose.isPending}
              maxLength={200}
              onChange={(event) => {
                setQuery(event.target.value);
                selectItem('');
              }}
            />
          </label>
          {search.isFetching ? <p role="status">Finding items…</p> : null}
          {search.error ? (
            <p role="alert" className="text-destructive">
              {search.error.message}
            </p>
          ) : null}
          {search.data?.length === 0 ? <p>No matching catalog items.</p> : null}
          {search.data?.length ? (
            <label className="block max-w-sm space-y-2 text-sm">
              <span>Catalog item</span>
              <StudioSelect
                className="min-h-11 w-full rounded-sm border border-border bg-surface-card px-3 focus-visible:outline-ring"
                required
                value={stale ? '' : medicineId}
                disabled={busy}
                onChange={(event) => selectItem(event.target.value)}
              >
                <option value="">Choose an item</option>
                {search.data.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.productName}
                  </option>
                ))}
              </StudioSelect>
            </label>
          ) : null}
          {stale && !search.isFetching ? (
            <p role="alert">The catalog item changed. Choose the item again before submitting.</p>
          ) : null}
          {current && !stale ? (
            <div className="max-w-sm space-y-2 text-sm">
              <p>Current counter pack rule: {packRule(current.wholePackOnly)}</p>
              <label className="block space-y-2">
                <span>Proposed counter pack rule</span>
                <StudioSelect
                  className="min-h-11 w-full"
                  wrapLabels
                  disabled={busy || reviewingItem || (checkingRule && wholePackOnly === undefined)}
                  value={wholePackOnly === undefined ? '' : String(wholePackOnly)}
                  onChange={(event) => {
                    const value = event.target.value;
                    setWholePackOnly(value === '' ? undefined : value === 'true');
                  }}
                >
                  <option value="">No change</option>
                  <option value={String(!current.wholePackOnly)} disabled={checkingRule}>
                    {packRule(!current.wholePackOnly)}
                  </option>
                </StudioSelect>
              </label>
              {pendingRule ? (
                <p>A pack rule change is already awaiting review for this item.</p>
              ) : null}
            </div>
          ) : null}
          <label className="block max-w-sm space-y-2 text-sm">
            <span>Proposed product name</span>
            <Input
              className="min-h-11"
              required={wholePackOnly === undefined}
              disabled={propose.isPending}
              maxLength={300}
              value={productName}
              onChange={(event) => setProductName(event.target.value)}
            />
          </label>
          <Button size="touch" disabled={!canSubmit} type="submit">
            {propose.isPending ? 'Submitting…' : 'Submit edit for review'}
          </Button>
          {propose.error ? (
            <p role="alert" className="text-destructive">
              {propose.error.message}
            </p>
          ) : null}
          {propose.isSuccess ? (
            <p role="status">
              Edit submitted for review. The published item changes after approval.
            </p>
          ) : null}
        </form>
      ) : null}
      {showPin ? (
        <div className="mb-4 max-w-sm space-y-2 text-sm">
          <label className="block space-y-2">
            <span>{ownApproval.catalogueLabel}</span>
            <Input
              className="min-h-11"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={64}
              aria-describedby="catalogue-approval-pin-reason"
              value={pin}
              onChange={(event) => setPin(event.target.value)}
            />
          </label>
          <p id="catalogue-approval-pin-reason" className="text-text-muted">
            {pinReason}
          </p>
        </div>
      ) : null}
      {queue.isPending ? <p role="status">Loading catalog edits…</p> : null}
      {decide.error ? (
        <p role="alert" className="mb-4 text-destructive">
          <PinAwareMessage message={decide.error.message} />
        </p>
      ) : null}
      {decisionNotice && !decide.error ? (
        <p role="status" className="mb-4 text-sm">
          {decisionNotice}
        </p>
      ) : null}
      {!queue.isPending && queue.data?.length === 0 ? (
        <p className="text-sm text-text-muted">No catalog edits are awaiting review.</p>
      ) : null}
      {reviewerView && <ReviewerApprovedImport />}
      <div className="space-y-4">
        {queue.data?.map((edit) => {
          const mode = approvalMode(edit.ownEdit);
          return (
            <article
              id={`catalogue-edit-${edit.id}`}
              key={edit.id}
              className="min-w-0 rounded-md border border-border p-4"
            >
              <h3 className="mb-2 break-words font-semibold">{edit.medicine.productName}</h3>
              <p className="mb-2 text-sm text-text-muted">
                {operationLabels[edit.operation] ?? 'Catalog edit'}
              </p>
              {edit.stale ? (
                <>
                  <StatusPill status="blocked" label="Out of date" />
                  <p className="my-2 text-sm">
                    This item changed after the edit was submitted, so it can no longer be approved.
                    Reject it and submit a new edit.
                  </p>
                </>
              ) : (
                <StatusPill status="pending" label="Pending review" />
              )}
              <p className="mb-2 break-words text-sm text-text-muted">
                Submitted by {edit.editor.name}
              </p>
              <dl className="my-4 grid gap-2 text-sm">
                {edit.targets.map((target, index) => (
                  <div key={`${target.label}-${index}`} className="flex min-w-0 flex-wrap gap-2">
                    <dt className="font-semibold">{target.label}</dt>
                    <dd className="break-words">{target.value}</dd>
                  </div>
                ))}
                {Object.entries(
                  (edit.operation === 'UPDATE_MEDICINE'
                    ? edit.changes
                    : (edit.changes as { json: unknown }).json) as Record<string, unknown>
                )
                  .filter(
                    ([field]) =>
                      field !== 'id' && !field.endsWith('Id') && !HIDDEN_FIELDS.has(field)
                  )
                  .map(([field, value]) => (
                    <div key={field} className="flex min-w-0 flex-wrap gap-2">
                      <dt className="font-semibold">{editLabels[field] ?? field}</dt>
                      <dd className="break-all">{displayChange(field, value)}</dd>
                    </div>
                  ))}
              </dl>
              {edit.operation === 'createStagedMedicines' && canDecide && !ownerPinApproval && (
                <div className="mb-4 space-y-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="touch"
                    aria-expanded={reviewId === edit.id}
                    onClick={() => setReviewId(reviewId === edit.id ? null : edit.id)}
                  >
                    {reviewId === edit.id
                      ? 'Close proposed medicines'
                      : 'Review proposed medicines'}
                  </Button>
                  {reviewId === edit.id && <ProposedImport editId={edit.id} />}
                </div>
              )}
              {canDecide && mode === 'OTHER_REVIEWER' ? (
                <p role="note" className="mb-4 text-sm">
                  You submitted this edit, so another reviewer must approve it.{' '}
                  {askReviewers(selfApproval.data?.reviewers ?? [])}
                </p>
              ) : null}
              {canDecide && mode === 'CHECKING' ? (
                selfApproval.error ? (
                  <p role="alert" className="mb-4 text-sm text-destructive">
                    {selfApproval.error.message}
                  </p>
                ) : (
                  <p className="mb-4 text-sm text-text-muted">
                    Checking who can approve this edit…
                  </p>
                )
              ) : null}
              {canDecide ? (
                <div className="flex flex-wrap gap-2">
                  {mode === 'DIRECT' || mode === 'PIN' ? (
                    <Button
                      size="touch"
                      disabled={decide.isPending || edit.stale || (mode === 'PIN' && !pin)}
                      onClick={() =>
                        decide.mutate({
                          editId: edit.id,
                          decision: 'APPROVE',
                          soloPin: mode === 'PIN' ? pin || undefined : undefined,
                        })
                      }
                    >
                      {decide.isPending ? 'Saving…' : 'Approve edit'}
                    </Button>
                  ) : null}
                  <Button
                    size="touch"
                    variant="destructive"
                    disabled={decide.isPending}
                    onClick={() => decide.mutate({ editId: edit.id, decision: 'REJECT' })}
                  >
                    Reject edit
                  </Button>
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
    </SectionCard>
  );
}
