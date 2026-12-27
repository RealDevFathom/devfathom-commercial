'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useState } from 'react';
import type { inferRouterOutputs } from '@trpc/server';
import { useWorkspaceTimeZone } from '@/components/entitlements-provider';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SelectField } from '@/components/ui/select-field';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { MissingPrescriptionReason } from '../../missing-prescription-reason';
import { validPrescriptionReason } from '@/lib/pharmacy/order-prescription';
import { formatOrderDateTime, formatOrderMoney } from '@/lib/pharmacy/customer-order-format';
import { trpc } from '@/lib/trpc';
import type { AppRouter } from '@/server/routers/_app';
import { useApprovalSecretKind } from '../../own-approval-copy';

type ShopQueue = inferRouterOutputs<AppRouter>['pharmacyOrdering']['shopQueue'];
type ShopRequest = ShopQueue['requests'][number];

function requestError(error: { message: string }) {
  const message: Record<string, string> = {
    STAFF_ACCESS_REQUIRED: 'A pharmacist assigned to this branch must review the prescription.',
    PRESCRIPTION_REASON_REQUIRED: 'Enter a reason for accepting without a prescription.',
    PRESCRIPTION_REQUIRED:
      'Check the prescription image and match each medicine to a current prescription.',
    PRESCRIPTION_REFUSED:
      'A pharmacist refused this prescription. Resolve the refusal in the pharmacist queue.',
    WITNESS_REQUIRED:
      'A different pharmacist must confirm this supply with a valid PIN or approval code.',
    CONTROLLED_DETAILS_REQUIRED:
      'Check the patient address, CNIC, dispensing consent and prescriber registration.',
    DAY_CLOSED: 'Reopen today for trading before starting a counter sale.',
    INVALID_STATE: 'The order has changed. Refresh the queue to see its current status.',
    RUNNER_REQUIRED: 'Choose an eligible runner for this branch.',
    RESERVATION_UNAVAILABLE:
      'Stock is no longer available. Check the held lots and reservation deadline.',
  };
  if (
    [
      'INSUFFICIENT_STOCK',
      'QUOTE_CHANGED',
      'QUOTE_QUANTITY_UNAVAILABLE',
      'ITEM_NOT_ORDERABLE',
    ].includes(error.message)
  )
    return 'Availability or the quote changed. No stock was reserved. Ask the customer to submit a fresh basket.';
  return (
    message[error.message] ??
    (/^[A-Z_]+$/.test(error.message)
      ? 'The order could not be updated. Refresh the queue and try again.'
      : error.message)
  );
}

function PrescriptionImage({
  branchId,
  requestId,
  onReview,
}: {
  branchId: string;
  requestId: string;
  onReview?: (hash: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const image = trpc.pharmacyOrdering.shopPrescription.useQuery(
    { branchId, requestId },
    { enabled: open, retry: false, gcTime: 0, refetchOnWindowFocus: false }
  );
  if (!open)
    return (
      <Button type="button" size="touch" variant="outline" onClick={() => setOpen(true)}>
        View private prescription
      </Button>
    );
  if (image.isError)
    return (
      <div role="alert" className="text-sm text-destructive">
        The prescription could not be opened. Check your branch access.{' '}
        <Button size="touch" variant="outline" onClick={() => void image.refetch()}>
          Retry
        </Button>
      </div>
    );
  if (!image.data || image.isPlaceholderData) return <p role="status">Opening prescription…</p>;
  const file = image.data;
  return (
    <div className="space-y-3">
      <Image
        unoptimized
        src={`data:${file.contentType};base64,${file.dataBase64}`}
        width={800}
        height={1000}
        alt="Customer’s private prescription"
        className="h-auto w-full rounded-sm"
        onLoad={() => setLoaded(true)}
      />
      {onReview && (
        <Label className="flex min-h-11 gap-2 text-sm">
          <input
            type="checkbox"
            disabled={!loaded}
            onChange={(event) => onReview(event.target.checked ? file.sha256 : '')}
          />
          I checked this prescription against the customer and each requested medicine.
        </Label>
      )}
      <Button
        size="touch"
        type="button"
        variant="outline"
        onClick={() => {
          setOpen(false);
          setLoaded(false);
          onReview?.('');
        }}
      >
        Hide prescription
      </Button>
    </div>
  );
}

function Request({
  request,
  branchId,
  canReview,
  currency,
  refresh,
}: {
  request: ShopRequest;
  branchId: string;
  canReview: boolean;
  currency: string;
  refresh: (notice: string) => Promise<void>;
}) {
  const timeZone = useWorkspaceTimeZone();
  const [reviewedImage, setReviewedImage] = useState('');
  const [missingReason, setMissingReason] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const decide = trpc.pharmacyOrdering.shopDecide.useMutation();
  async function save(decision: 'ACCEPT' | 'REJECT') {
    try {
      await decide.mutateAsync({
        branchId,
        requestId: request.id,
        decision,
        ...(reviewedImage && decision === 'ACCEPT' ? { reviewedImage } : {}),
        ...(!request.prescriptionNeeded && decision === 'ACCEPT'
          ? { missingPrescriptionReason: missingReason.trim() }
          : {}),
      });
      await refresh(
        decision === 'ACCEPT'
          ? 'Stock reserved. Continue in the branch fulfilment queue.'
          : 'Request declined. No stock was reserved.'
      );
    } catch {
      /* The mutation error is shown by the affected request. */
    }
  }
  const waiting = request.prescriptionNeeded && !canReview;
  return (
    <article className="space-y-3 rounded-md border border-border-subtle bg-surface-sunken p-4 text-sm wrap-anywhere">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">
          {request.customer.displayName}{' '}
          {request.customer.phoneLast4 && `· …${request.customer.phoneLast4}`}
        </h3>
        <StatusPill
          status="pending"
          label={request.prescriptionNeeded ? 'Pharmacist review' : 'Pending'}
        />
      </div>
      <p className="text-text-muted">
        {request.id.slice(-8)} · {formatOrderDateTime(request.createdAt, timeZone)}
      </p>
      <p>
        {request.fulfillment === 'COLLECT'
          ? 'Cash on collection'
          : `Cash on delivery · ${request.addressLine}, ${request.city}`}
      </p>
      {request.deliveryInstructions && (
        <p className="text-text-muted">{request.deliveryInstructions}</p>
      )}
      <ul className="space-y-2 border-y border-border-subtle py-3">
        {request.lines.map((line, index) => (
          <li className="flex flex-wrap justify-between gap-2" key={index}>
            <span>
              {line.quantity} × {line.productName} · {line.presentation} · {line.packLabel} (
              {line.unitsPerPack} units)
              {line.prescriptionNeeded ? ' · Rx' : ''}
            </span>
            <span className="font-mono tabular-nums">
              {formatOrderMoney(line.quantity * line.unitPriceMinor, currency)}
            </span>
          </li>
        ))}
      </ul>
      <p className="font-semibold">Cash due {formatOrderMoney(request.totalMinor, currency)}</p>
      {waiting ? (
        <p className="text-text-muted">
          Only a branch pharmacist can review and decide this request.
        </p>
      ) : (
        <>
          {request.prescriptionNeeded && (
            <PrescriptionImage
              branchId={branchId}
              requestId={request.id}
              onReview={setReviewedImage}
            />
          )}
          {!request.prescriptionNeeded && !rejecting && (
            <MissingPrescriptionReason
              value={missingReason}
              onChange={setMissingReason}
              disabled={decide.isPending}
            />
          )}
          {rejecting && (
            <p>
              Decline this request? The customer will see the decision and must place a new order.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {rejecting ? (
              <Button
                size="touch"
                variant="outline"
                disabled={decide.isPending}
                onClick={() => setRejecting(false)}
              >
                Go back
              </Button>
            ) : (
              <Button
                size="touch"
                disabled={
                  decide.isPending ||
                  (request.prescriptionNeeded
                    ? !reviewedImage
                    : !validPrescriptionReason(missingReason))
                }
                onClick={() => void save('ACCEPT')}
              >
                {decide.isPending
                  ? 'Saving…'
                  : request.prescriptionNeeded
                    ? 'Approve and reserve'
                    : 'Accept and reserve'}
              </Button>
            )}
            <Button
              size="touch"
              variant="destructive"
              disabled={decide.isPending}
              onClick={() => (rejecting ? void save('REJECT') : setRejecting(true))}
            >
              {rejecting ? 'Confirm decline' : 'Decline'}
            </Button>
          </div>
          {decide.error && (
            <p role="alert" className="text-destructive">
              {requestError(decide.error)}
            </p>
          )}
        </>
      )}
    </article>
  );
}

export function ShopRequests({ branchId, currency }: { branchId: string; currency: string }) {
  const utils = trpc.useUtils();
  const [notice, setNotice] = useState('');
  const queue = trpc.pharmacyOrdering.shopQueue.useQuery({ branchId }, { retry: false });
  async function refresh(message: string) {
    setNotice(message);
    await Promise.all([
      queue.refetch(),
      utils.pharmacyOrdering.staffQueue.invalidate({ branchId }),
      utils.pharmacyOrdering.catalog.invalidate(),
    ]);
  }
  return (
    <SectionCard
      eyebrow="Online store"
      title="Shop requests"
      actions={
        <Button
          variant="outline"
          size="touch"
          disabled={queue.isFetching}
          onClick={() => void refresh('')}
        >
          Refresh
        </Button>
      }
    >
      {notice && (
        <p role="status" className="mb-3 text-sm text-success">
          {notice}
        </p>
      )}
      {queue.isError ? (
        <p role="alert" className="text-sm text-destructive">
          Shop requests are unavailable. Check your branch access and refresh.
        </p>
      ) : !queue.data || queue.isPlaceholderData ? (
        <p role="status">Loading shop requests…</p>
      ) : queue.data.requests.length ? (
        <div className="space-y-3">
          <p className="text-sm text-text-muted">
            Accept a request to reserve stock for 30 minutes. Take cash at collection or through the
            assigned runner.
          </p>
          {queue.data.requests.map((request) => (
            <Request
              key={request.id}
              request={request}
              branchId={branchId}
              currency={currency}
              canReview={queue.data.canReview}
              refresh={refresh}
            />
          ))}
        </div>
      ) : (
        <p className="text-sm text-text-muted">No shop requests are waiting for review.</p>
      )}
    </SectionCard>
  );
}

export function ShopDispenseForm({
  branchId,
  orderId,
  requestId,
  runnerUserId,
  delivery,
}: {
  branchId: string;
  orderId: string;
  requestId: string;
  runnerUserId: string;
  delivery: boolean;
}) {
  const timeZone = useWorkspaceTimeZone();
  const utils = trpc.useUtils();
  const secret = useApprovalSecretKind();
  const options = trpc.pharmacyOrdering.shopDispenseOptions.useQuery(
    { branchId, orderId },
    { retry: false, gcTime: 0 }
  );
  const dispense = trpc.pharmacyOrdering.shopDispense.useMutation();
  if (options.isError)
    return (
      <p role="alert" className="text-sm text-destructive">
        {requestError(options.error)}{' '}
        <Button size="touch" variant="outline" onClick={() => void options.refetch()}>
          Retry
        </Button>
      </p>
    );
  if (!options.data || options.isPlaceholderData)
    return <p role="status">Checking prescription records…</p>;
  const { lines, witnesses } = options.data;
  const controlled = lines.some((line) => line.controlled);
  const needWitness = controlled || delivery;
  const missing = lines.some((line) => !line.choices.length);
  return (
    <form
      className="grid min-w-0 basis-full gap-3 text-sm"
      onSubmit={async (event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const get = (name: string) => String(data.get(name) ?? '');
        const pin = event.currentTarget.elements.namedItem('pin') as HTMLInputElement | null;
        if (pin) pin.value = '';
        try {
          await dispense.mutateAsync({
            branchId,
            orderId,
            runnerUserId: delivery ? runnerUserId : undefined,
            references: lines.map((line) => ({
              orderLineId: line.id,
              prescriptionLineId: get(line.id),
            })),
            ...(controlled
              ? { patientAddress: get('address'), rxSerialWritten: data.has('serial') }
              : {}),
            ...(needWitness
              ? { witness: { staffProfileId: get('witness'), pin: get('pin') } }
              : {}),
          });
          await utils.pharmacyOrdering.staffQueue.invalidate({ branchId });
        } catch {
          /* Show the server refusal below. */
        }
      }}
    >
      <PrescriptionImage branchId={branchId} requestId={requestId} />
      {missing && (
        <p>
          Record the missing prescription in{' '}
          <Link href="/pharmacy/prescriptions" className="underline">
            Prescriptions
          </Link>
          , then return here.
        </p>
      )}
      {lines.map((line) => (
        <div key={line.id} className="min-w-0">
          <Label htmlFor={line.id}>Prescription for {line.productName}</Label>
          <SelectField className="mt-2 h-11 w-full" id={line.id} name={line.id} required>
            <option value="">Select a prescription</option>
            {line.choices.map((choice) => (
              <option key={choice.id} value={choice.id}>
                {choice.prescriber} · {choice.id.slice(-6)} · valid until{' '}
                {formatOrderDateTime(choice.validUntil, timeZone).split(',')[0]}
              </option>
            ))}
          </SelectField>
        </div>
      ))}
      {controlled && (
        <>
          <Label className="grid gap-2">
            Patient address for the controlled register
            <Input className="h-11" name="address" required minLength={3} maxLength={300} />
          </Label>
          <Label className="flex min-h-11 gap-2">
            <input type="checkbox" name="serial" />
            Register serial written on prescription
          </Label>
        </>
      )}
      {needWitness && (
        <>
          <Label htmlFor={`witness-${orderId}`}>Independent pharmacist</Label>
          <SelectField required className="h-11 w-full" name="witness" id={`witness-${orderId}`}>
            <option value="">Select a pharmacist</option>
            {witnesses.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </SelectField>
          {!witnesses.length && (
            <p className="text-warning">
              A different branch pharmacist with approval access must witness this supply.
            </p>
          )}
          <Label className="grid gap-2">
            {secret === 'CODE' ? 'Witness approval code' : 'Witness PIN'}
            <Input
              className="h-11"
              name="pin"
              type="password"
              autoComplete="off"
              inputMode="numeric"
              required
              pattern="[0-9]{4,8}"
              maxLength={8}
            />
          </Label>
        </>
      )}
      {dispense.error && (
        <p role="alert" className="text-destructive">
          {requestError(dispense.error)}
        </p>
      )}
      <Button
        size="touch"
        type="submit"
        disabled={
          dispense.isPending ||
          missing ||
          (delivery && !runnerUserId) ||
          (needWitness && !witnesses.length)
        }
      >
        {dispense.isPending
          ? 'Checking supply…'
          : delivery
            ? 'Dispense and dispatch'
            : 'Start counter sale'}
      </Button>
    </form>
  );
}

export function OrderReturnWitness({ branchId, orderId }: { branchId: string; orderId: string }) {
  const profiles = trpc.pharmacyOrdering.subscriptionCycleApprovers.useQuery(
    { branchId },
    { retry: false }
  );
  const secret = useApprovalSecretKind();
  return (
    <div className="grid gap-3 sm:col-span-2">
      <Label htmlFor={`return-witness-${orderId}`}>
        Independent pharmacist for controlled return
      </Label>
      <SelectField id={`return-witness-${orderId}`} name="returnWitness" className="h-11 w-full">
        <option value="">Select a pharmacist</option>
        {profiles.data
          ?.filter((row) => !row.self)
          .map((row) => (
            <option key={row.id} value={row.id}>
              {row.name}
            </option>
          ))}
      </SelectField>
      {profiles.isError && (
        <p role="alert" className="text-sm text-destructive">
          Pharmacists are unavailable. Refresh and try again.
        </p>
      )}
      <Label className="grid gap-2">
        {secret === 'CODE' ? 'Return witness approval code' : 'Return witness PIN'}
        <Input
          className="h-11"
          name="returnPin"
          type="password"
          autoComplete="off"
          inputMode="numeric"
          pattern="[0-9]{4,8}"
          maxLength={8}
        />
      </Label>
    </div>
  );
}

export function readOrderWitness(form: HTMLFormElement) {
  const pin = form.elements.namedItem('returnPin') as HTMLInputElement | null;
  if (!pin?.value) return {};
  const controlledWitness = {
    staffProfileId: String(new FormData(form).get('returnWitness') ?? ''),
    pin: pin.value,
  };
  pin.value = '';
  return { controlledWitness };
}
