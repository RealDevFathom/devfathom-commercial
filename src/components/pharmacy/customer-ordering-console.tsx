'use client';

import { SelectField as StudioSelect } from '@/components/ui/select-field';
import { useWorkspaceTimeZone } from '@/components/entitlements-provider';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import type { inferRouterOutputs } from '@trpc/server';
import { PackageCheck, Search, ShoppingBasket, Store, Truck } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { validPrescriptionReason } from '@/lib/pharmacy/order-prescription';
import { MissingPrescriptionReason } from './missing-prescription-reason';
import { useOwnApprovalInput } from './own-approval-copy';
import {
  ShopDispenseForm,
  ShopRequests,
  OrderReturnWitness,
  readOrderWitness,
} from './store/acceptance/shop-queue';
import { DeliveryEvidenceForm } from './delivery-evidence-form';
import { trpc } from '@/lib/trpc';
import { formatOrderDateTime, formatOrderMoney } from '@/lib/pharmacy/customer-order-format';
import type { AppRouter } from '@/server/routers/_app';

type Outputs = inferRouterOutputs<AppRouter>;
type CatalogItem = Outputs['pharmacyOrdering']['catalog'][number];
type CustomerOrder = NonNullable<Outputs['pharmacyOrdering']['mine'][number]>;
type StaffOrder = Outputs['pharmacyOrdering']['staffQueue'][number];
type CollectionClosure = {
  reason: string;
  managerPin?: string;
  deviceId?: string;
  verifiedLotIds?: string[];
  controlledWitness?: { staffProfileId: string; pin: string };
};
type CartLine = CatalogItem & { quantity: number };
type ActionDetails = CollectionClosure | { missingPrescriptionReason: string };
type Notice = { tone: 'success' | 'danger' | 'neutral'; message: string; quoteIssue?: boolean };

const orderPlacedNotice: Notice = {
  tone: 'success',
  message: 'Order proposed and branch stock reserved.',
};

function focusQuoteAlert(alert: HTMLDivElement | null) {
  alert?.focus();
}

function packSizeLabel(units: number) {
  return `${units} ${units === 1 ? 'unit' : 'units'} per pack`;
}

export function customerOrderingErrorMessage(error: { message: string }) {
  const messages: Record<string, string> = {
    // DEV-631: checkout opens a counter sale, which a closed business day refuses.
    DAY_CLOSED:
      "Today's business day is closed, so no counter sale can be started. The owner or a manager can reopen today for trading on Day close.",
    CUSTOMER_ACCOUNT_REQUIRED: 'Ask pharmacy staff to link this sign-in to your customer account.',
    ITEM_NOT_ORDERABLE: 'That item is not available for customer ordering.',
    INSUFFICIENT_STOCK: 'Stock changed before placement. Review the basket and try again.',
    QUOTE_CHANGED:
      'A pack size or price changed. No order was placed. Review the catalog, then remove each changed pack from your basket and add it again.',
    QUOTE_QUANTITY_UNAVAILABLE:
      'There aren’t enough packs at this price and size. No order was placed. Try fewer packs or ask the pharmacy.',
    INVALID_STATE: 'That order has already moved to another stage. Refresh and try again.',
    RUNNER_REQUIRED: 'This person cannot deliver for this branch',
    INVALID_FULFILLMENT: 'This action does not apply to this collection or delivery order.',
    COLLECTION_REASON_REQUIRED: 'Enter a short reason for closing this collection.',
    PRESCRIPTION_REASON_REQUIRED: 'Enter a reason for accepting without a prescription.',
    PRESCRIPTION_REQUIRED: 'This order needs a prescription. Ask a pharmacist to review it.',
    REFUND_DRAWER_REQUIRED: 'Enter the open till device ID for the cash refund.',
    COLLECTION_LOTS_REQUIRED:
      'Check the lot IDs on every uncollected pack. Resolve any unidentified returns at the counter first.',
    PAYMENT_RECONCILIATION_REQUIRED:
      'Reconcile the original provider payment at the counter before closing this order.',
    STAFF_ACCESS_REQUIRED: 'Only staff assigned to this branch can close this collection.',
    SALE_NOT_COMPLETED: 'Complete the linked counter sale before completing this order.',
    CUSTOMER_NOT_FOUND: 'That customer could not be found. Check the customer and try again.',
    ORDER_NOT_FOUND: 'That order could not be found. Refresh and try again.',
    RESERVATION_UNAVAILABLE: 'The stock held for this order is no longer available.',
    INVALID_DELIVERY_DISTANCE: 'That address is outside the delivery distance for this branch.',
    WITNESS_REQUIRED: 'An independent pharmacist must witness this controlled supply.',
    SHOP_CASH_REQUIRED:
      'Take the agreed cash total at collection or record the delivery remittance.',
    REQUEST_KEY_CONFLICT:
      'This basket changed after an earlier attempt was already placed. Check My orders before placing it again.',
  };
  const known = messages[error.message];
  if (known) return known;
  // A bare code word is never shown to staff; ordinary sentences pass through.
  return /^[A-Z][A-Z0-9_]{2,}$/.test(error.message)
    ? 'That could not be done. Nothing was changed. Try again.'
    : error.message;
}

function PrescriptionHistory({ detail }: { detail: unknown }) {
  if (!detail || typeof detail !== 'object') return null;
  if ('prescriptionReviewed' in detail && detail.prescriptionReviewed === true)
    return <p>Prescription reviewed by pharmacist.</p>;
  if ('missingPrescriptionReason' in detail && typeof detail.missingPrescriptionReason === 'string')
    return <p>Accepted without a prescription · {detail.missingPrescriptionReason}</p>;
  return null;
}

function UncollectedForm({
  order,
  pending,
  onClose,
}: {
  order: CustomerOrder & Partial<Pick<StaffOrder, 'counterSale' | 'shopOrder'>>;
  pending: boolean;
  onClose: (closure: CollectionClosure) => void;
}) {
  const [reason, setReason] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [managerPin, setManagerPin] = useState('');
  const [lots, setLots] = useState('');
  const approval = useOwnApprovalInput();
  return (
    <form
      className="mt-4 grid gap-3 border-t border-border-subtle pt-3 sm:grid-cols-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending || !reason.trim()) return;
        onClose({
          reason: reason.trim(),
          ...readOrderWitness(event.currentTarget),
          ...(deviceId.trim() ? { deviceId: deviceId.trim() } : {}),
          ...(managerPin ? { managerPin } : {}),
          ...(lots.trim() ? { verifiedLotIds: lots.trim().split(/[\s,]+/) } : {}),
        });
        setManagerPin('');
      }}
    >
      <Label className="grid gap-1 sm:col-span-2">
        Reason for non-collection
        <Input
          required
          maxLength={160}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </Label>
      {order.counterSaleId && order.counterSale?.status !== 'VOID' ? (
        <>
          <Label className="grid gap-1">
            Open till device ID for a cash refund
            <Input value={deviceId} onChange={(event) => setDeviceId(event.target.value)} />
          </Label>
          <Label className="grid gap-1">
            {approval.label} for a refund
            <Input
              type="password"
              autoComplete="off"
              inputMode="numeric"
              pattern={approval.pattern}
              maxLength={approval.maxLength}
              value={managerPin}
              onChange={(event) => setManagerPin(event.target.value)}
            />
          </Label>
          {order.counterSale?.lines?.some((line) => line.medicine.controlled) && (
            <OrderReturnWitness branchId={order.branchId} orderId={order.id} />
          )}
          {order.counterSale?.status === 'COMPLETED' ? (
            <Label className="grid gap-1 sm:col-span-2">
              Lot IDs verified on the uncollected packs (separate with spaces)
              <Input value={lots} onChange={(event) => setLots(event.target.value)} />
            </Label>
          ) : null}
        </>
      ) : null}
      <Button
        type="submit"
        variant="outline"
        size="lg"
        className="justify-self-start"
        disabled={pending || !reason.trim()}
      >
        Not collected
      </Button>
    </form>
  );
}

export function OrderCard({
  order,
  staff,
  runnerUserId,
  onRunnerChange,
  onAction,
  pending,
  runners,
  currency,
}: {
  order: CustomerOrder & Partial<Pick<StaffOrder, 'counterSale' | 'shopOrder'>>;
  staff: boolean;
  runnerUserId: string;
  onRunnerChange: (value: string) => void;
  onAction: (action: string, order: CustomerOrder, details?: ActionDetails) => void;
  pending: string | null;
  runners: Array<{ id: string; name: string }>;
  currency: string;
}) {
  const timeZone = useWorkspaceTimeZone();
  const [missingReason, setMissingReason] = useState('');
  const total = order.lines.reduce((sum, line) => sum + line.lineTotalMinor, 0);
  const next =
    order.status === 'PROPOSED'
      ? 'accept'
      : order.status === 'ACCEPTED'
        ? 'pack'
        : order.status === 'PACKING'
          ? order.fulfillment === 'COLLECT'
            ? 'ready'
            : 'dispatch'
          : order.status === 'READY_FOR_COLLECTION' || order.status === 'OUT_FOR_DELIVERY'
            ? order.counterSaleId
              ? 'complete'
              : 'checkout'
            : null;
  return (
    <article className="rounded-md border border-border-subtle bg-surface-sunken p-4 wrap-anywhere">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-mono text-xs tracking-wide text-text-muted uppercase">
            {order.shopOrder ? `Shop ${order.shopOrder.id.slice(-8)} · ` : null}
            {order.id.slice(-8)} · {order.branch.name}
          </p>
          <h3 className="mt-1 font-display text-base font-semibold text-text-strong">
            {order.customer.displayName}
          </h3>
          <p className="mt-1 text-sm text-text-muted">
            {order.fulfillment === 'COLLECT'
              ? 'Collect at branch'
              : `${order.addressLine}, ${order.city}`}
          </p>
          {staff && order.deliveryInstructions && (
            <p className="text-sm text-text-body wrap-anywhere">{order.deliveryInstructions}</p>
          )}
          {order.shopOrder && (
            <p className="text-sm text-text-muted">
              {order.fulfillment === 'COLLECT' ? 'Cash on collection' : 'Cash on delivery'} ·{' '}
              {order.counterSale?.status === 'COMPLETED' ? 'Settled' : 'Awaiting settlement'}
            </p>
          )}
        </div>
        <div className="text-right">
          <StatusPill status={order.status} />
          <p className="mt-2 font-mono text-xs tabular-nums text-text-strong">
            Quoted total: {formatOrderMoney(total, currency)}
          </p>
        </div>
      </div>
      <ul className="mt-4 space-y-2 border-t border-border-subtle pt-3 text-sm">
        {order.lines.map((line) => (
          <li key={line.id} className="flex justify-between gap-4">
            <span className="text-text-body">
              {line.quantity} × {line.medicine.brandName ?? line.medicine.productName}
            </span>
            <span className="font-mono tabular-nums text-text-muted">
              {formatOrderMoney(line.lineTotalMinor, currency)}
            </span>
          </li>
        ))}
      </ul>
      <ol aria-label="Order tracking" className="mt-3 space-y-1 text-sm text-text-muted">
        {order.events.map((event) => (
          <li key={event.id}>
            {event.kind === 'CANCELLED' && event.fromStatus === 'READY_FOR_COLLECTION'
              ? 'Not collected'
              : event.kind.replaceAll('_', ' ')}{' '}
            · {formatOrderDateTime(event.occurredAt, timeZone)}
            {staff && event.kind === 'ACCEPTED' && 'detail' in event && (
              <PrescriptionHistory detail={event.detail} />
            )}
          </li>
        ))}
        {order.deliveryEvidence.map((event) => (
          <li key={event.id}>
            {event.action.replaceAll('_', ' ')} · {formatOrderDateTime(event.occurredAt, timeZone)}
          </li>
        ))}
      </ol>
      {staff && order.fulfillment === 'COLLECT' && order.status === 'READY_FOR_COLLECTION' ? (
        <UncollectedForm
          order={order}
          pending={pending !== null}
          onClose={(closure) => onAction('notCollected', order, closure)}
        />
      ) : null}
      {staff &&
      order.fulfillment === 'DELIVER' &&
      ['READY_FOR_COLLECTION', 'OUT_FOR_DELIVERY', 'COMPLETED'].includes(order.status) ? (
        <DeliveryEvidenceForm
          controlled={order.counterSale?.lines?.some((line) => line.medicine.controlled)}
          branchId={order.branchId}
          orderId={order.id}
          currency={currency}
        />
      ) : null}
      {order.runner ? (
        <p className="mt-3 text-xs text-text-muted">Runner: {order.runner.name}</p>
      ) : null}
      {['PROPOSED', 'ACCEPTED', 'PACKING', 'READY_FOR_COLLECTION'].includes(order.status) ? (
        <p className="mt-3 text-xs text-text-muted">
          {order.status === 'READY_FOR_COLLECTION'
            ? 'Original reservation deadline'
            : 'Reservation expires'}{' '}
          {formatOrderDateTime(order.reservationExpiresAt, timeZone)}
        </p>
      ) : null}
      {staff && next === 'accept' && (
        <div className="mt-4">
          <MissingPrescriptionReason
            value={missingReason}
            onChange={setMissingReason}
            disabled={pending !== null}
          />
        </div>
      )}
      {staff && next ? (
        <div className="mt-4 flex flex-wrap items-end gap-2">
          {next === 'dispatch' ? (
            <div className="min-w-48 flex-1">
              <Label htmlFor={`runner-${order.id}`}>Assigned runner</Label>
              <StudioSelect
                id={`runner-${order.id}`}
                className="h-11 w-full rounded-sm border border-border-default bg-surface-raised px-3 text-sm"
                value={runnerUserId}
                onChange={(event) => onRunnerChange(event.target.value)}
              >
                <option value="">Select a staff runner</option>
                {runners.map((runner) => (
                  <option key={runner.id} value={runner.id}>
                    {runner.name}
                  </option>
                ))}
              </StudioSelect>
            </div>
          ) : null}
          {order.shopOrder?.prescriptionNeeded && (next === 'checkout' || next === 'dispatch') ? (
            <ShopDispenseForm
              branchId={order.branchId}
              requestId={order.shopOrder.id}
              orderId={order.id}
              delivery={next === 'dispatch'}
              runnerUserId={runnerUserId}
            />
          ) : (
            <Button
              size={next === 'accept' ? 'touch' : 'lg'}
              disabled={
                pending !== null ||
                (next === 'dispatch' && !runnerUserId) ||
                (next === 'accept' && !validPrescriptionReason(missingReason))
              }
              onClick={() =>
                next === 'accept'
                  ? onAction(next, order, { missingPrescriptionReason: missingReason.trim() })
                  : onAction(next, order)
              }
            >
              {next === 'accept'
                ? 'Accept proposal'
                : next === 'pack'
                  ? 'Start packing'
                  : next === 'ready'
                    ? 'Mark ready'
                    : next === 'dispatch'
                      ? 'Send with runner'
                      : next === 'checkout'
                        ? 'Start counter sale'
                        : 'Complete order'}
            </Button>
          )}
          {['PROPOSED', 'ACCEPTED', 'PACKING', 'READY_FOR_COLLECTION'].includes(order.status) &&
          !order.counterSaleId ? (
            <>
              <Button
                variant="destructive"
                size="lg"
                disabled={pending !== null}
                onClick={() => onAction('cancel', order)}
              >
                Cancel
              </Button>
              <Button
                variant="outline"
                size="lg"
                disabled={pending !== null}
                onClick={() => onAction('expire', order)}
              >
                Expire if due
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      {order.counterSaleId ? (
        <Link
          className="mt-3 inline-flex text-sm font-semibold text-primary underline-offset-4 hover:underline"
          href={`/pharmacy/counter?orderSaleId=${encodeURIComponent(order.counterSaleId)}&branchId=${encodeURIComponent(order.branchId)}`}
        >
          Open linked counter sale
        </Link>
      ) : null}
    </article>
  );
}

export function PharmacyCustomerOrderingConsole() {
  const utils = trpc.useUtils();
  const [selectedBranchId, setSelectedBranchId] = useState('');
  const [search, setSearch] = useState('');
  const [cart, setCart] = useState<CartLine[]>([]);
  const [fulfillment, setFulfillment] = useState<'COLLECT' | 'DELIVER'>('COLLECT');
  const [payment, setPayment] = useState<'CASH' | 'CARD' | 'BANK_TRANSFER' | 'WALLET' | 'CREDIT'>(
    'CASH'
  );
  const [addressLine, setAddressLine] = useState('');
  const [city, setCity] = useState('');
  const [deliveryInstructions, setDeliveryInstructions] = useState('');
  const [customerSearch, setCustomerSearch] = useState('');
  const [actingCustomerId, setActingCustomerId] = useState('');
  const [draftAccount, setDraftAccount] = useState<'staff' | { selfId?: string }>({});
  const wasStaff = draftAccount === 'staff';
  const [runnerByOrder, setRunnerByOrder] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  function clearDelivery() {
    setAddressLine('');
    setCity('');
    setDeliveryInstructions('');
  }

  function resetStaffCustomer() {
    setCustomerSearch('');
    setActingCustomerId('');
    clearDelivery();
  }

  const branchesQuery = trpc.pharmacyOrdering.branches.useQuery();
  const branches = branchesQuery.data?.branches ?? [];
  const branchesReady = Boolean(
    branchesQuery.data &&
    !branchesQuery.isError &&
    !branchesQuery.isLoading &&
    !branchesQuery.isPlaceholderData
  );
  const branchId = branches.some((branch) => branch.id === selectedBranchId)
    ? selectedBranchId
    : (branches[0]?.id ?? '');
  // Reset before rendering another branch with the old basket. A failed refresh keeps the draft.
  if (branchesReady && selectedBranchId && selectedBranchId !== branchId) {
    setSelectedBranchId(branchId);
    if (wasStaff) resetStaffCustomer();
    if (cart.length) {
      setCart([]);
      setNotice({
        tone: 'danger',
        message:
          'Your branch is no longer available. We cleared your basket. Review the branch before adding packs again.',
      });
    }
  }
  const catalogQuery = trpc.pharmacyOrdering.catalog.useQuery(
    { branchId, search },
    { enabled: Boolean(branchId), staleTime: 5_000 }
  );
  const mineQuery = trpc.pharmacyOrdering.mine.useQuery();
  const staffQueueQuery = trpc.pharmacyOrdering.staffQueue.useQuery(
    { branchId },
    { enabled: Boolean(branchId), retry: false }
  );
  const customersQuery = trpc.pharmacyOrdering.customers.useQuery(
    { query: customerSearch.trim() },
    { retry: false }
  );
  const runnersQuery = trpc.pharmacyOrdering.runners.useQuery(
    { branchId },
    { enabled: Boolean(branchId) && staffQueueQuery.isSuccess, retry: false }
  );
  const staff =
    staffQueueQuery.isSuccess &&
    !staffQueueQuery.isPlaceholderData &&
    !staffQueueQuery.isPending &&
    !staffQueueQuery.isError;
  // Staff can have a linked personal account too. Never fall back to it on loss of access.
  const selfId = branchesQuery.data?.customer?.id;
  if (staff && !wasStaff) {
    setDraftAccount('staff');
    clearDelivery();
  } else if (!wasStaff && branchesReady && draftAccount.selfId !== selfId) {
    setDraftAccount({ selfId });
    clearDelivery();
  }
  // Both the branch queue and the customer lookup require staff access.
  const staffDenied =
    staffQueueQuery.error?.data?.code === 'FORBIDDEN' ||
    staffQueueQuery.error?.data?.code === 'UNAUTHORIZED';
  const customerAccessDenied =
    customersQuery.error?.data?.code === 'FORBIDDEN' ||
    customersQuery.error?.data?.code === 'UNAUTHORIZED';
  if (wasStaff && (staffDenied || customerAccessDenied) && (actingCustomerId || customerSearch)) {
    resetStaffCustomer();
  }
  const selfService =
    !wasStaff &&
    !staffQueueQuery.isPending &&
    !staffQueueQuery.isPlaceholderData &&
    staffQueueQuery.error?.data?.code === 'FORBIDDEN' &&
    customersQuery.error?.data?.code === 'FORBIDDEN' &&
    !!selfId;
  const searching =
    customersQuery.isFetching || customersQuery.isPending || customersQuery.isPlaceholderData;
  const retryCustomerLookup =
    customersQuery.isError &&
    !searching &&
    (staff || (!wasStaff && staffDenied && selfId && !customerAccessDenied));
  const customersReady = customersQuery.isSuccess && !searching && !customersQuery.isError;
  const customers = customersReady ? (customersQuery.data ?? []) : [];
  const customer = customers.find((row) => row.id === actingCustomerId);
  if (actingCustomerId && customersReady && !customersQuery.isStale && !customer) {
    setActingCustomerId('');
    clearDelivery();
  }
  const staffLoadFailed = staffQueueQuery.isError && !staffDenied;
  const ordersQuery = staff || staffLoadFailed ? staffQueueQuery : mineQuery;
  const currency = branchesQuery.data?.currency ?? 'PKR';

  const place = trpc.pharmacyOrdering.place.useMutation();
  // X11a: one key per distinct order payload, reused when the same submit is retried.
  const placeKey = useRef<{ signature: string; key: string } | null>(null);
  const cancelMine = trpc.pharmacyOrdering.cancelMine.useMutation();
  const transition = trpc.pharmacyOrdering.transition.useMutation();
  const startCheckout = trpc.pharmacyOrdering.startCheckout.useMutation();
  const complete = trpc.pharmacyOrdering.complete.useMutation();

  const totalMinor = useMemo(
    () => cart.reduce((sum, line) => sum + line.unitPriceMinor * line.quantity, 0),
    [cart]
  );
  const changingBranchClearsBasket = cart.length > 0 && branches.length > 1;

  const canPlace =
    pending === null &&
    cart.length > 0 &&
    branchesReady &&
    !!branchId &&
    !staffQueueQuery.isFetching &&
    (staff ? !!customer : selfService && !searching) &&
    (fulfillment !== 'DELIVER' || (!!addressLine.trim() && !!city.trim()));

  // A branch refresh or access change can supersede a customer lookup during checkout.
  const checkingCustomer = useRef(false);
  useLayoutEffect(() => {
    return () => {
      checkingCustomer.current = false;
    };
  }, [branchId, branchesReady, staff, staffQueueQuery.isFetching, actingCustomerId]);

  async function refresh() {
    await Promise.all([
      utils.pharmacyOrdering.mine.invalidate(),
      utils.pharmacyOrdering.staffQueue.invalidate(),
      utils.pharmacyOrdering.catalog.invalidate(),
    ]);
  }

  function add(item: CatalogItem) {
    if (notice === orderPlacedNotice) setNotice(null);
    // Pin even the default branch in case a branch refresh changes the list order.
    setSelectedBranchId(branchId);
    setCart((current) => {
      const existing = current.find((line) => line.packLevelId === item.packLevelId);
      if (!existing) return [...current, { ...item, quantity: 1 }];
      if (existing.quantity >= item.availablePacks) return current;
      return current.map((line) =>
        line.packLevelId === item.packLevelId ? { ...line, quantity: line.quantity + 1 } : line
      );
    });
  }

  async function submitOrder() {
    if (!canPlace) return;
    setPending('place');
    setNotice(null);
    try {
      // React Query marks cached results stale by age without automatically refetching.
      if (staff && customersQuery.isStale) {
        checkingCustomer.current = true;
        const result = await customersQuery.refetch();
        if (
          !checkingCustomer.current ||
          !result?.isSuccess ||
          result.isPlaceholderData ||
          result.isFetching ||
          result.isStale ||
          !result.data.some((row) => row.id === actingCustomerId)
        )
          return;
      }
      const payload = {
        branchId,
        ...(staff && customer ? { customerId: customer.id } : {}),
        fulfillment,
        intendedPaymentMethod: payment,
        ...(fulfillment === 'DELIVER'
          ? {
              addressLine,
              city,
              ...(deliveryInstructions ? { deliveryInstructions } : {}),
            }
          : {}),
        lines: cart.map((line) => ({
          medicineId: line.medicineId,
          presentationId: line.presentationId,
          packLevelId: line.packLevelId,
          saleUnit: 'PACK' as const,
          quantity: line.quantity,
          quotedPack: {
            unitsPerPack: line.unitsPerPack,
            unitPriceMinor: line.unitPriceMinor,
          },
        })),
      };
      const signature = JSON.stringify(payload);
      if (placeKey.current?.signature !== signature) {
        placeKey.current = { signature, key: crypto.randomUUID() };
      }
      await place.mutateAsync({ ...payload, clientRequestKey: placeKey.current.key });
      placeKey.current = null;
      setCart([]);
      if (staff) resetStaffCustomer();
      setNotice(orderPlacedNotice);
      await refresh();
    } catch (error) {
      const failure = error as { message: string };
      const quoteIssue =
        failure.message === 'QUOTE_CHANGED' || failure.message === 'QUOTE_QUANTITY_UNAVAILABLE';
      setNotice({ tone: 'danger', message: customerOrderingErrorMessage(failure), quoteIssue });
      if (quoteIssue) {
        await utils.pharmacyOrdering.catalog.invalidate({ branchId });
      }
    } finally {
      setPending(null);
    }
  }

  async function staffAction(action: string, order: CustomerOrder, details?: ActionDetails) {
    setPending(`${action}:${order.id}`);
    setNotice(null);
    try {
      if (action === 'checkout') {
        const result = await startCheckout.mutateAsync({ branchId, orderId: order.id });
        setNotice({
          tone: 'success',
          message: `Counter sale ${result.saleId.slice(-8)} is ready for the intended ${order.intendedPaymentMethod.toLowerCase()} tender.`,
        });
      } else if (action === 'complete') {
        await complete.mutateAsync({ branchId, orderId: order.id });
      } else {
        await transition.mutateAsync({
          branchId,
          orderId: order.id,
          action: action as
            'accept' | 'pack' | 'ready' | 'dispatch' | 'cancel' | 'expire' | 'notCollected',
          ...details,
          ...(action === 'dispatch' ? { runnerUserId: runnerByOrder[order.id] } : {}),
        });
      }
      await refresh();
    } catch (error) {
      setNotice({
        tone: 'danger',
        message: customerOrderingErrorMessage(error as { message: string }),
      });
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="grid min-w-0 gap-6 xl:grid-cols-[minmax(0,1.35fr)_minmax(22rem,0.65fr)]">
      <div className="min-w-0 space-y-6">
        <SectionCard
          eyebrow="Storefront"
          title="Orderable pharmacy catalog"
          titleLevel={2}
          actions={
            <label className="relative block min-w-52">
              <span className="sr-only">Search catalog</span>
              <Search aria-hidden className="absolute top-2.5 left-3 size-4 text-text-muted" />
              <Input
                className="pl-9"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search OTC products"
              />
            </label>
          }
        >
          {branchesQuery.isError ? (
            <div role="alert" className="mb-4">
              <p className="text-sm text-destructive">
                The branches could not be loaded. Nothing was changed.
              </p>
              <Button
                className="mt-3"
                variant="outline"
                size="touch"
                onClick={() => void branchesQuery.refetch()}
              >
                Try again
              </Button>
            </div>
          ) : null}
          <div className="mb-4 grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="order-branch" className="mb-2">
                Fulfilling branch
              </Label>
              <StudioSelect
                id="order-branch"
                className="h-11 w-full rounded-sm border border-border-default bg-surface-raised px-3 text-sm"
                value={branchId}
                disabled={pending === 'place' || !branchesReady}
                aria-describedby={changingBranchClearsBasket ? 'order-branch-hint' : undefined}
                onChange={(event) => {
                  if (event.target.value === branchId) return;
                  setSelectedBranchId(event.target.value);
                  if (wasStaff) resetStaffCustomer();
                  setCart([]);
                  setNotice(null);
                }}
              >
                {branches.map((branch) => (
                  <option key={branch.id} value={branch.id}>
                    {branch.name} · {branch.city}
                  </option>
                ))}
              </StudioSelect>
              {changingBranchClearsBasket ? (
                <p id="order-branch-hint" className="mt-2 text-xs text-text-muted">
                  Changing branches clears your basket.
                </p>
              ) : null}
            </div>
            {staff ? (
              <div>
                <Label htmlFor="acting-customer" className="mb-2">
                  Ordering for customer
                </Label>
                <StudioSelect
                  id="acting-customer"
                  disabled={pending === 'place'}
                  search={{
                    value: customerSearch,
                    placeholder: 'Search by name or phone',
                    loading: searching,
                    onChange: (text) => {
                      if (actingCustomerId) clearDelivery();
                      setCustomerSearch(text);
                      setActingCustomerId('');
                    },
                  }}
                  className="h-11 w-full rounded-sm border border-border-default bg-surface-raised px-3 text-sm"
                  value={customer?.id ?? ''}
                  onChange={(event) => {
                    if (event.target.value !== actingCustomerId) clearDelivery();
                    setSelectedBranchId(branchId);
                    setActingCustomerId(event.target.value);
                  }}
                >
                  <option value="">Select a customer</option>
                  {customers.map((customer) => (
                    <option key={customer.id} value={customer.id}>
                      {customer.displayName}
                      {customer.phoneLast4 ? ` · •••• ${customer.phoneLast4}` : ''}
                    </option>
                  ))}
                </StudioSelect>
              </div>
            ) : null}
            {retryCustomerLookup ? (
              <div role="alert" className="self-end sm:col-span-2">
                <p id="order-customer-error" className="text-sm text-destructive">
                  {staff
                    ? 'Customers could not be loaded. Try the search again.'
                    : 'The customer account could not be verified. Nothing was changed.'}
                </p>
                <Button
                  className="mt-3"
                  aria-describedby="order-customer-error"
                  variant="outline"
                  size="touch"
                  onClick={() => void customersQuery.refetch()}
                >
                  Try again
                </Button>
              </div>
            ) : null}
          </div>
          {catalogQuery.isLoading ? (
            <div className="rounded-md border border-border-subtle bg-surface-sunken p-6 text-sm text-text-muted">
              Checking branch stock…
            </div>
          ) : catalogQuery.isError ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/5 p-6"
            >
              <p className="text-sm text-destructive">Catalog could not be loaded.</p>
              <Button
                className="mt-3"
                variant="outline"
                onClick={() => void catalogQuery.refetch()}
              >
                Try again
              </Button>
            </div>
          ) : catalogQuery.data?.length ? (
            <div className="grid gap-3 sm:grid-cols-2">
              {catalogQuery.data.map((item) => {
                const inBasket = cart.find((line) => line.packLevelId === item.packLevelId);
                const quoteChanged =
                  inBasket &&
                  (inBasket.unitsPerPack !== item.unitsPerPack ||
                    inBasket.unitPriceMinor !== item.unitPriceMinor);
                return (
                  <article
                    key={`${item.medicineId}:${item.packLevelId}`}
                    className="rounded-md border border-border-subtle p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <p className="font-semibold text-text-strong">
                          {item.brandName ?? item.productName}
                        </p>
                        <p className="mt-1 text-xs text-text-muted">
                          {item.presentation} · {item.packLabel}
                        </p>
                        <p className="text-xs text-text-muted">
                          {packSizeLabel(item.unitsPerPack)}
                        </p>
                      </div>
                      <StatusPill
                        status="in stock"
                        tone="success"
                        label={`${item.availablePacks} ${item.availablePacks === 1 ? 'pack' : 'packs'}`}
                      />
                    </div>
                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-sm tabular-nums text-text-strong">
                        {formatOrderMoney(item.unitPriceMinor, currency)} per pack
                      </span>
                      <Button
                        size="touch"
                        disabled={
                          pending === 'place' ||
                          !branchesReady ||
                          !branchId ||
                          item.availablePacks < 1 ||
                          quoteChanged
                        }
                        onClick={() => add(item)}
                      >
                        Add
                      </Button>
                    </div>
                    {quoteChanged ? (
                      <p className="mt-2 text-sm text-warning">
                        The pack size or price changed. Remove this pack from your basket before
                        adding it again.
                      </p>
                    ) : null}
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="rounded-md border border-border-subtle bg-surface-sunken p-6 text-sm text-text-muted">
              No non-prescription, saleable item with available stock matches this branch and
              search.
            </div>
          )}
        </SectionCard>

        {staff && branchesReady && branchId ? (
          <ShopRequests key={branchId} branchId={branchId} currency={currency} />
        ) : null}
        <SectionCard
          eyebrow="Orders"
          title={staff || staffLoadFailed ? 'Branch fulfilment queue' : 'Your orders'}
          titleLevel={2}
        >
          {ordersQuery.isError ? (
            <div role="alert">
              <p className="text-sm text-destructive">
                The orders could not be loaded. Nothing was changed.
              </p>
              <Button
                className="mt-3"
                variant="outline"
                size="touch"
                onClick={() => void ordersQuery.refetch()}
              >
                Try again
              </Button>
            </div>
          ) : ordersQuery.isLoading ? (
            <p className="text-sm text-text-muted">Loading orders…</p>
          ) : (staff ? staffQueueQuery.data : mineQuery.data)?.length ? (
            <div className="space-y-3">
              {(staff ? staffQueueQuery.data : mineQuery.data)?.map((order) => (
                <OrderCard
                  key={order.id}
                  order={order}
                  staff={staff}
                  runnerUserId={runnerByOrder[order.id] ?? ''}
                  onRunnerChange={(value) =>
                    setRunnerByOrder((current) => ({ ...current, [order.id]: value }))
                  }
                  onAction={staffAction}
                  pending={pending}
                  runners={runnersQuery.data ?? []}
                  currency={currency}
                />
              ))}
            </div>
          ) : (
            <p className="text-sm text-text-muted">
              {staff ? 'No customer orders at this branch.' : 'You have not placed an order yet.'}
            </p>
          )}
          {!staff && mineQuery.data?.some((order) => order.status === 'PROPOSED') ? (
            <div className="mt-4 space-y-2 border-t border-border-subtle pt-4">
              {mineQuery.data
                .filter((order) => order.status === 'PROPOSED')
                .map((order) => (
                  <Button
                    key={order.id}
                    variant="destructive"
                    disabled={pending !== null}
                    onClick={async () => {
                      setPending(`cancel:${order.id}`);
                      try {
                        await cancelMine.mutateAsync({
                          branchId: order.branchId,
                          orderId: order.id,
                        });
                        await refresh();
                      } catch (error) {
                        setNotice({
                          tone: 'danger',
                          message: customerOrderingErrorMessage(error as { message: string }),
                        });
                      } finally {
                        setPending(null);
                      }
                    }}
                  >
                    Cancel proposal {order.id.slice(-8)}
                  </Button>
                ))}
            </div>
          ) : null}
        </SectionCard>
      </div>

      <aside className="space-y-6 xl:sticky xl:top-6 xl:self-start">
        <SectionCard eyebrow="Basket" title="Order proposal" titleLevel={2}>
          {notice?.quoteIssue ? (
            <div
              role="alert"
              tabIndex={-1}
              ref={focusQuoteAlert}
              className="mb-4 rounded-md border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive focus-visible:ring-2 focus-visible:ring-ring"
            >
              {notice.message}
            </div>
          ) : null}
          {cart.length ? (
            <ul className="space-y-3">
              {cart.map((line) => (
                <li
                  key={line.packLevelId}
                  className="flex items-center justify-between gap-3 border-b border-border-subtle pb-3"
                >
                  <div>
                    <p className="text-sm font-semibold text-text-strong">
                      {line.brandName ?? line.productName}
                    </p>
                    <p className="text-xs text-text-muted">
                      {line.quantity} × {line.packLabel}
                    </p>
                    <p className="text-xs tabular-nums text-text-muted">
                      {packSizeLabel(line.unitsPerPack)} ·{' '}
                      {formatOrderMoney(line.unitPriceMinor, currency)} per pack
                    </p>
                  </div>
                  <Button
                    size="touch"
                    variant="outline"
                    disabled={pending === 'place'}
                    onClick={() => {
                      setCart((current) =>
                        current.filter((item) => item.packLevelId !== line.packLevelId)
                      );
                      if (notice?.quoteIssue) setNotice(null);
                    }}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="flex items-center gap-3 rounded-md bg-surface-sunken p-4 text-sm text-text-muted">
              <ShoppingBasket aria-hidden className="size-5" />
              Add an in-stock OTC pack to begin.
            </div>
          )}

          <fieldset disabled={pending === 'place'} className="mt-5 grid grid-cols-2 gap-2">
            <legend className="mb-2 text-sm font-semibold text-text-strong">Fulfilment</legend>
            <Button
              type="button"
              size="touch"
              variant={fulfillment === 'COLLECT' ? 'default' : 'outline'}
              onClick={() => setFulfillment('COLLECT')}
            >
              <Store aria-hidden /> Collect
            </Button>
            <Button
              type="button"
              size="touch"
              variant={fulfillment === 'DELIVER' ? 'default' : 'outline'}
              onClick={() => setFulfillment('DELIVER')}
            >
              <Truck aria-hidden /> Deliver
            </Button>
          </fieldset>

          {fulfillment === 'DELIVER' ? (
            <div className="mt-4 space-y-3">
              <div>
                <Label htmlFor="delivery-address" className="mb-2">
                  Delivery address
                </Label>
                <Input
                  id="delivery-address"
                  className="h-11"
                  disabled={pending === 'place'}
                  value={addressLine}
                  onChange={(event) => setAddressLine(event.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="delivery-city" className="mb-2">
                  City
                </Label>
                <Input
                  id="delivery-city"
                  className="h-11"
                  disabled={pending === 'place'}
                  value={city}
                  onChange={(event) => setCity(event.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="delivery-notes" className="mb-2">
                  Delivery instructions
                </Label>
                <Input
                  id="delivery-notes"
                  className="h-11"
                  disabled={pending === 'place'}
                  value={deliveryInstructions}
                  onChange={(event) => setDeliveryInstructions(event.target.value)}
                />
              </div>
            </div>
          ) : null}

          <div className="mt-4">
            <Label htmlFor="payment-intent" className="mb-2">
              Intended payment method
            </Label>
            <StudioSelect
              id="payment-intent"
              disabled={pending === 'place'}
              className="h-11 w-full rounded-sm border border-border-default bg-surface-raised px-3 text-sm"
              value={payment}
              onChange={(event) => setPayment(event.target.value as typeof payment)}
            >
              <option value="CASH">Cash at fulfilment</option>
              <option value="CARD">Card at fulfilment</option>
              <option value="BANK_TRANSFER">Bank transfer</option>
              <option value="WALLET">Wallet at counter</option>
              <option value="CREDIT">Approved credit</option>
            </StudioSelect>
            <p className="mt-2 text-xs leading-relaxed text-text-muted">
              This is an intention only. No online payment is taken; staff settle the linked counter
              sale.
            </p>
          </div>

          <div className="mt-5 flex items-center justify-between gap-3 border-t border-border-subtle pt-4">
            <div>
              <p className="font-mono text-xs tracking-wide text-text-muted uppercase">Total</p>
              <p className="font-display text-xl font-semibold text-text-strong">
                {formatOrderMoney(totalMinor, currency)}
              </p>
            </div>
            <Button size="touch" disabled={!canPlace} onClick={() => void submitOrder()}>
              <PackageCheck aria-hidden /> Place order
            </Button>
          </div>
        </SectionCard>

        {notice && !notice.quoteIssue ? (
          <div
            role={notice.tone === 'danger' ? 'alert' : 'status'}
            className={
              notice.tone === 'danger'
                ? 'rounded-md border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive'
                : 'rounded-md border border-success/30 bg-success/5 p-4 text-sm text-success'
            }
          >
            {notice.message}
          </div>
        ) : null}
      </aside>
    </div>
  );
}
