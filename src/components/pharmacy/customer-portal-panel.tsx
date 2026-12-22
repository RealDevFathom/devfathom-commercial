'use client';

import { SelectField as StudioSelect } from '@/components/ui/select-field';

import { useState } from 'react';
import type { inferRouterOutputs } from '@trpc/server';

import { Button, buttonVariants } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { trpc } from '@/lib/trpc';
import type { AppRouter } from '@/server/routers/_app';

type PortalRequest =
  inferRouterOutputs<AppRouter>['pharmacyOrdering']['portalQueue']['requests'][number];

const KIND_LABELS: Record<string, string> = {
  REFILL: 'Refill request',
  RX_ORDER: 'Prescription photo order',
  KHATA_PAYMENT: 'Raast khata payment',
};

const ERROR_MESSAGES: Record<string, string> = {
  PHONE_REQUIRED: 'Add a phone number to this customer’s patient record first.',
  CUSTOMER_NOT_FOUND: 'That customer is no longer active.',
  KIND_NOT_ALLOWED: 'Your role cannot decide this request.',
  INVALID_STATE: 'This request was already decided. Refresh the queue.',
  REQUEST_NOT_FOUND: 'This request was already decided. Refresh the queue.',
  DAY_CLOSED: 'Open the business day before recording a payment.',
  BUSINESS_DATE_NOT_CURRENT: 'Payments use today’s business date only. Refresh and try again.',
  REFERENCE_ALREADY_RECORDED:
    'A khata payment with this transfer reference is already recorded. Reject this duplicate request.',
};

function money(minor: number, currency: string) {
  return new Intl.NumberFormat('en-PK', { style: 'currency', currency }).format(minor / 100);
}

/**
 * Staff side of the customer PWA (DEV-15 / #762): share a sign-in link with a
 * customer, and decide what customers send from the app. A prescription-photo
 * order or refill stays pending until a pharmacist verifies it.
 */
export function CustomerPortalPanel() {
  const utils = trpc.useUtils();
  const branchesQuery = trpc.pharmacyOrdering.branches.useQuery();
  const [customerSearch, setCustomerSearch] = useState('');
  const customersQuery = trpc.pharmacyOrdering.customers.useQuery(
    { query: customerSearch.trim() },
    { retry: false }
  );
  const [branchChoice, setBranchChoice] = useState('');
  const branchId = branchChoice || branchesQuery.data?.branches[0]?.id || '';
  const currency = branchesQuery.data?.currency ?? 'PKR';
  const queueQuery = trpc.pharmacyOrdering.portalQueue.useQuery(
    { branchId },
    { enabled: Boolean(branchId), retry: false }
  );
  const mint = trpc.pharmacyOrdering.portalLink.useMutation();
  const decide = trpc.pharmacyOrdering.portalDecide.useMutation();
  const confirm = trpc.pharmacyOrdering.portalConfirmPayment.useMutation();
  const [recipient, setRecipient] = useState<{
    branchId: string;
    customerId: string;
    link?: string;
    error?: string;
  } | null>(null);
  const [rejecting, setRejecting] = useState<PortalRequest | null>(null);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger'; message: string } | null>(
    null
  );

  if (queueQuery.error?.data?.code === 'FORBIDDEN') return null;

  const customers =
    customersQuery.isError || customersQuery.isPlaceholderData ? [] : (customersQuery.data ?? []);
  const selected =
    recipient?.branchId === branchId && customers.some((c) => c.id === recipient.customerId)
      ? recipient
      : null;
  const link = selected?.link;
  const canShare =
    !!branchId && !!selected && !!queueQuery.data && !customersQuery.isFetching && !mint.isPending;

  const fail = (error: { message: string }) =>
    setNotice({ tone: 'danger', message: ERROR_MESSAGES[error.message] ?? error.message });

  async function shareLink() {
    if (!canShare || !selected) return;
    // Only this selection can receive the result, even if the same customer is chosen again.
    const request = { branchId, customerId: selected.customerId };
    setRecipient(request);
    setNotice(null);
    try {
      const minted = await mint.mutateAsync(request);
      const url = new URL(minted.path, window.location.origin).toString();
      setRecipient((current) => (current === request ? { ...request, link: url } : current));
    } catch (error) {
      const message = (error as Error).message;
      setRecipient((current) =>
        current === request ? { ...request, error: ERROR_MESSAGES[message] ?? message } : current
      );
    }
  }

  async function act(request: PortalRequest, action: 'VERIFY' | 'REJECT' | 'CONFIRM') {
    setNotice(null);
    try {
      if (action === 'CONFIRM') {
        // The server books the payment on today's business date.
        const slip = await confirm.mutateAsync({ branchId, requestId: request.id });
        setNotice({ tone: 'success', message: `Payment recorded · ${slip.receiptReference}` });
      } else {
        await decide.mutateAsync({ branchId, requestId: request.id, decision: action });
        setNotice({
          tone: 'success',
          message: action === 'VERIFY' ? 'Request verified.' : 'Request rejected.',
        });
      }
      await utils.pharmacyOrdering.portalQueue.invalidate();
    } catch (error) {
      fail(error as Error);
    }
  }

  const queue = queueQuery.data;
  const busy = decide.isPending || confirm.isPending;
  // The shared text never names a medicine (WhatsApp policy): only the link.
  const whatsappHref = link
    ? `https://wa.me/?text=${encodeURIComponent(`Open your pharmacy account: ${link}`)}`
    : '';

  return (
    <SectionCard eyebrow="Customer app" title="Customer app requests">
      <div className="space-y-6">
        <p className="text-sm text-text-muted">
          Share a sign-in link, then verify prescription photos and refills, and confirm Raast khata
          payments.
        </p>
        {queue?.canSendCodes === false && (
          <p role="status" className="text-sm text-warning">
            Codes cannot be sent yet: set up WhatsApp first
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-start">
          <div className="space-y-1.5">
            <Label htmlFor="portal-branch">Branch</Label>
            <StudioSelect
              id="portal-branch"
              value={branchId}
              onChange={(event) => {
                setBranchChoice(event.target.value);
                setRecipient(null);
              }}
              className="min-h-11 w-full rounded-sm border border-border bg-surface-raised px-3 text-sm text-text-strong focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 focus-visible:outline-none"
            >
              {(branchesQuery.data?.branches ?? []).map((branch) => (
                <option key={branch.id} value={branch.id}>
                  {branch.name}
                </option>
              ))}
            </StudioSelect>
          </div>
          <div className="min-w-0 space-y-1.5 wrap-anywhere">
            <Label htmlFor="portal-customer">Customer</Label>
            <StudioSelect
              id="portal-customer"
              search={{
                value: customerSearch,
                placeholder: 'Search by name or phone',
                loading: customersQuery.isFetching,
                onChange: (text) => {
                  setCustomerSearch(text);
                  setRecipient(null);
                },
              }}
              value={selected?.customerId ?? ''}
              onChange={(event) => {
                const customerId = event.target.value;
                setRecipient(customerId ? { branchId, customerId } : null);
              }}
              className="min-h-11 w-full rounded-sm border border-border bg-surface-raised px-3 text-sm text-text-strong focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 focus-visible:outline-none"
            >
              <option value="">Choose a customer</option>
              {customers.map((customer) => (
                <option key={customer.id} value={customer.id}>
                  {customer.displayName}
                  {customer.phoneLast4 ? ` · •••• ${customer.phoneLast4}` : ''}
                </option>
              ))}
            </StudioSelect>
            {customersQuery.isError ? (
              <p role="alert" className="text-sm text-destructive">
                Customers could not be loaded. Try again or refresh the page.
              </p>
            ) : !customersQuery.isFetching && customerSearch.trim() && !customers.length ? (
              <p role="status" className="text-sm text-text-muted">
                No matching customers. Try another name or phone number.
              </p>
            ) : null}
          </div>
          <Button size="touch" className="sm:mt-6" onClick={shareLink} disabled={!canShare}>
            {mint.isPending ? 'Creating link…' : 'Create app link'}
          </Button>
        </div>

        {selected?.error && (
          <p role="alert" className="text-sm text-destructive">
            {selected.error}
          </p>
        )}

        {link ? (
          <div className="space-y-2 rounded-md border border-border-subtle bg-surface-sunken p-4">
            <p className="text-sm text-text-muted">
              The customer opens this link and signs in with a code sent to their phone.
            </p>
            <p className="font-mono text-xs break-all text-text-strong">{link}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => void navigator.clipboard?.writeText(link)}
              >
                Copy link
              </Button>
              <a
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
                href={whatsappHref}
                target="_blank"
                rel="noreferrer"
              >
                Share on WhatsApp
              </a>
            </div>
          </div>
        ) : null}

        {notice ? (
          <p
            role={notice.tone === 'danger' ? 'alert' : 'status'}
            className={
              notice.tone === 'danger' ? 'text-sm text-destructive' : 'text-sm text-success'
            }
          >
            {notice.message}
          </p>
        ) : null}

        {queueQuery.isLoading ? (
          <p className="text-sm text-text-muted" role="status">
            Loading customer requests…
          </p>
        ) : queueQuery.error ? (
          <p className="text-sm text-destructive" role="alert">
            Customer requests could not be loaded. Refresh to try again.
          </p>
        ) : !queue?.requests.length ? (
          <p className="text-sm text-text-muted">No customer requests are waiting.</p>
        ) : (
          <ul className="divide-y divide-border-subtle" aria-label="Pending customer requests">
            {queue.requests.map((request) => {
              const clinical = request.kind === 'REFILL' || request.kind === 'RX_ORDER';
              return (
                <li key={request.id} className="flex flex-wrap items-start gap-3 py-4">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-text-strong">
                        {request.customer.displayName}
                      </span>
                      <StatusPill
                        status="pending"
                        label={clinical ? 'Needs pharmacist' : 'Check merchant account'}
                      />
                    </div>
                    <p className="text-sm text-text-body">
                      {KIND_LABELS[request.kind] ?? request.kind}
                      {request.refillSale ? ` · receipt ${request.refillSale.receiptNumber}` : ''}
                      {request.amountMinor != null
                        ? ` · ${money(request.amountMinor, currency)} · ref ${request.payerReference}`
                        : ''}
                    </p>
                    {request.note ? (
                      <p className="text-sm text-text-muted">“{request.note}”</p>
                    ) : null}
                    {request.prescriptionFileRef ? (
                      <a
                        className="text-sm text-primary underline-offset-4 hover:underline"
                        href={request.prescriptionFileRef}
                        target="_blank"
                        rel="noreferrer"
                      >
                        View prescription photo
                      </a>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {clinical && queue.canVerifyPrescriptions ? (
                      <Button size="touch" disabled={busy} onClick={() => act(request, 'VERIFY')}>
                        Verify
                      </Button>
                    ) : null}
                    {!clinical && queue.canConfirmPayments ? (
                      <Button size="touch" disabled={busy} onClick={() => act(request, 'CONFIRM')}>
                        Confirm payment
                      </Button>
                    ) : null}
                    {(clinical && queue.canVerifyPrescriptions) ||
                    (!clinical && queue.canConfirmPayments) ? (
                      <Button
                        size="touch"
                        variant="destructive"
                        disabled={busy}
                        onClick={() => setRejecting(request)}
                      >
                        Reject
                      </Button>
                    ) : (
                      <span className="text-xs text-text-muted">
                        {clinical ? 'A pharmacist decides this.' : 'The counter confirms this.'}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {rejecting ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setRejecting(null);
          }}
        >
          <DialogContent className="sm:max-w-md">
            <DialogTitle>Reject this request?</DialogTitle>
            <DialogDescription>
              {rejecting.customer.displayName} will be told the request was not accepted. This
              cannot be undone.
            </DialogDescription>
            <DialogFooter>
              <Button variant="outline" className="h-11" onClick={() => setRejecting(null)}>
                Keep request
              </Button>
              <Button
                variant="destructive"
                className="h-11"
                disabled={busy}
                onClick={() => {
                  const target = rejecting;
                  setRejecting(null);
                  void act(target, 'REJECT');
                }}
              >
                Reject request
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </SectionCard>
  );
}
