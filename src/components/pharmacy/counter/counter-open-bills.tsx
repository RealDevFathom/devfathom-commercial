'use client';

import { useEffect, useId, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { StatusPill } from '@/components/ui/status-pill';
import { formatMinor } from '@/lib/pharmacy/counter-receipt';
import { formatShopTime } from '@/lib/pharmacy/counter-copy';
import type { SaleVoidReason } from '@/lib/pharmacy/sale-void-reasons';
import { workspaceTimezone } from '@/lib/timezone';
import { CounterVoidDialog } from './counter-void-dialog';

export type CounterOpenBill = {
  saleId: string;
  status: 'OPEN' | 'HELD';
  createdAt: Date | string;
  updatedAt?: Date | string;
  openedBy: string | null;
  lineCount: number;
  reservedUnits: number;
  netMinor: number;
  tenderedMinor: number;
  customerOrder: boolean;
};

type Props = {
  bills: readonly CounterOpenBill[] | undefined;
  loading: boolean;
  paused?: boolean;
  error: string | null;
  activeSaleId: string | null;
  /** True while the counter is busy or a payment outcome is unresolved. */
  disabled: boolean;
  onRefresh: () => void | Promise<unknown>;
  onAfterBusy?: () => Promise<void>;
  onResume: (bill: CounterOpenBill) => Promise<boolean>;
  onVoid: (bill: CounterOpenBill, reason: SaleVoidReason) => Promise<boolean>;
  /** The shop's (workspace) time zone; times show in it, not the browser's. */
  timeZone?: string | null;
};

function openedLabel(bill: CounterOpenBill, timeZone?: string | null): string {
  const time = formatShopTime(bill.createdAt, workspaceTimezone(timeZone));
  return bill.openedBy ? `Opened ${time} by ${bill.openedBy}` : `Opened ${time}`;
}

/** "opened Dec 8, 10:30 AM PKT, 3 lines, PKR 120.00": names one bill to a screen reader and in the void dialog. */
export function billIdentity(bill: CounterOpenBill, timeZone?: string | null): string {
  const time = formatShopTime(bill.createdAt, workspaceTimezone(timeZone));
  return `opened ${time}, ${bill.lineCount} ${bill.lineCount === 1 ? 'line' : 'lines'}, ${formatMinor(bill.netMinor)}`;
}

// A confirmation belongs to the reviewed version of one bill, even if its ID stays the same.
function billVersion(bill: CounterOpenBill, timeZone?: string | null) {
  return JSON.stringify([
    bill.saleId,
    bill.status,
    bill.createdAt,
    bill.updatedAt,
    bill.openedBy,
    bill.lineCount,
    bill.reservedUnits,
    bill.netMinor,
    bill.tenderedMinor,
    bill.customerOrder,
    timeZone,
  ]);
}

/**
 * DEV-623: every unpaid OPEN or HELD bill in the branch. Each one keeps its stock
 * allocated, so a bill lost to a reload or another browser is resumed or voided
 * here. The server re-checks the branch gate and the transition on every action.
 */
export function CounterOpenBills({
  bills,
  loading,
  paused,
  error,
  activeSaleId,
  disabled,
  onRefresh,
  onAfterBusy,
  onResume,
  onVoid,
  timeZone,
}: Props) {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<string | null>(null);
  const [formKey, setFormKey] = useState(0);
  // Lock immediately, before the query observer reports fetching. If a bill is still being
  // edited, start the read only after the action finishes and only while the list is open.
  const [refresh, setRefresh] = useState<Promise<unknown> | 'deferred' | 'failed' | null>(null);
  const afterBusy = onAfterBusy ?? onRefresh;
  function requestList() {
    setRefresh(disabled ? 'deferred' : (onRefresh() ?? null));
  }
  useEffect(() => {
    if (!open || !refresh || refresh === 'failed' || (refresh === 'deferred' && disabled)) return;
    let active = true;
    const pending = refresh === 'deferred' ? afterBusy() : refresh;
    void Promise.resolve(pending).then(
      () => {
        if (active) setRefresh(null);
      },
      () => {
        if (active) setRefresh('failed');
      }
    );
    return () => {
      active = false;
    };
  }, [open, refresh, disabled, afterBusy]);

  const failure = error || (refresh === 'failed' ? 'Open bills could not be loaded.' : null);
  const checking = loading || (refresh && refresh !== 'failed');
  const status = paused
    ? 'Open bills are paused. Check your connection.'
    : checking
      ? bills
        ? 'Refreshing open bills…'
        : 'Loading open bills…'
      : null;
  const blocked = disabled || Boolean(failure || status);
  const confirmVoid =
    !blocked && open && selection
      ? bills?.find((bill) => !bill.tenderedMinor && billVersion(bill, timeZone) === selection)
      : undefined;
  // Never revive the reason if a later read happens to match the old bill again.
  if (selection && !confirmVoid) setSelection(null);
  const statusId = useId();
  const reasonId = useId();
  const count = bills?.length ?? 0;
  return (
    <>
      <Button
        variant="outline"
        className="h-11"
        onClick={() => {
          setOpen(true);
          requestList();
        }}
      >
        Open bills{count ? ` (${count})` : ''}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="pharmacy-workspace [&_[data-slot=dialog-close]]:min-h-11 [&_[data-slot=dialog-close]]:min-w-11 max-h-[85dvh] overflow-y-auto sm:max-w-xl">
          <DialogTitle>Open and held bills</DialogTitle>
          <DialogDescription>
            Unpaid bills keep their stock off the shelf until they are paid or voided. Resume a bill
            to finish it, or void it to put its stock back.
          </DialogDescription>
          {status ? (
            <p id={statusId} role="status" className="text-sm text-text-muted">
              {status}
            </p>
          ) : null}
          {failure ? (
            <div className="grid gap-2">
              <p role="alert" className="text-sm text-destructive">
                {failure}
              </p>
              <Button
                variant="outline"
                className="h-11 justify-self-start"
                onClick={requestList}
                disabled={Boolean(status)}
                aria-describedby={status ? statusId : undefined}
              >
                Retry
              </Button>
            </div>
          ) : !count && status ? null : !count ? (
            <p className="text-sm text-text-muted">No open or held bills in this branch.</p>
          ) : (
            <ul className="grid gap-3" aria-label="Open and held bills">
              {bills!.map((bill, index) => {
                const current = bill.saleId === activeSaleId;
                // The server refuses this void too; the money must be refunded first.
                const paid = bill.tenderedMinor > 0;
                const paidReason = `refund-first-${bill.saleId}`;
                const busyReason = `${reasonId}-busy-${index}`;
                const lockReason = disabled ? busyReason : status ? statusId : undefined;
                const currentReason = `${reasonId}-current-${index}`;
                return (
                  <li
                    key={bill.saleId}
                    className="grid gap-2 border-b border-border-subtle pb-3 last:border-b-0"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusPill
                        status={bill.status === 'HELD' ? 'held' : 'open'}
                        tone={bill.status === 'HELD' ? 'warning' : 'info'}
                        label={bill.status === 'HELD' ? 'Held' : 'Open'}
                      />
                      {current ? (
                        <StatusPill status="active" tone="info" label="On this counter" />
                      ) : null}
                      {bill.customerOrder ? (
                        <StatusPill status="order" tone="neutral" label="Customer order" />
                      ) : null}
                    </div>
                    <p className="text-sm text-text-body">{openedLabel(bill, timeZone)}</p>
                    <p className="text-sm text-text-body">
                      {bill.lineCount} {bill.lineCount === 1 ? 'line' : 'lines'} ·{' '}
                      {bill.reservedUnits} {bill.reservedUnits === 1 ? 'unit' : 'units'} held ·{' '}
                      <span className="font-mono tabular-nums">{formatMinor(bill.netMinor)}</span>
                      {bill.tenderedMinor ? (
                        <>
                          {' '}
                          · paid{' '}
                          <span className="font-mono tabular-nums">
                            {formatMinor(bill.tenderedMinor)}
                          </span>
                        </>
                      ) : null}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        className="h-11"
                        disabled={blocked || current}
                        aria-label={`${current ? 'On this counter' : 'Resume'}: bill ${billIdentity(bill, timeZone)}`}
                        aria-describedby={lockReason ?? (current ? currentReason : undefined)}
                        onClick={() => {
                          void onResume(bill).then((done) => {
                            if (done) setOpen(false);
                          });
                        }}
                      >
                        {current ? 'On this counter' : 'Resume'}
                      </Button>
                      <Button
                        variant="outline"
                        className="h-11"
                        disabled={blocked || paid}
                        aria-label={`Void bill ${billIdentity(bill, timeZone)}`}
                        aria-describedby={
                          [lockReason, paid ? paidReason : ''].filter(Boolean).join(' ') ||
                          undefined
                        }
                        onClick={() => {
                          setFormKey((key) => key + 1);
                          setSelection(billVersion(bill, timeZone));
                        }}
                      >
                        Void
                      </Button>
                    </div>
                    {disabled ? (
                      <p id={busyReason} className="text-sm text-text-muted">
                        Wait for the current counter action to finish or review payment status.
                      </p>
                    ) : null}
                    {current && !disabled ? (
                      <p id={currentReason} className="text-sm text-text-muted">
                        This bill is already on this counter.
                      </p>
                    ) : null}
                    {paid ? (
                      <p id={paidReason} className="text-sm text-text-muted">
                        Payment was taken on this bill. A manager or owner must refund it before the
                        bill can be voided.
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          {/* Nested in the list dialog so focus returns to it on close. */}
          <CounterVoidDialog
            key={formKey}
            open={Boolean(confirmVoid)}
            onOpenChange={(next) => {
              if (!next) setSelection(null);
            }}
            busy={blocked}
            billSummary={confirmVoid ? billIdentity(confirmVoid, timeZone) : undefined}
            onConfirm={(reason) => {
              if (!confirmVoid) return;
              void onVoid(confirmVoid, reason).then(() => setSelection(null));
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
