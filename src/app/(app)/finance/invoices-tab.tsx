'use client';

import { SelectField as StudioSelect } from '@/components/ui/select-field';

import { InvoiceAdjustments } from '@/components/finance/invoice-adjustments';
import { invoiceTotals, invoiceTotalsError } from '@/lib/finance/invoice-totals';
import { moneyLabel } from '@/lib/finance/currency';
import { MAX_MONEY, multiplyMoney } from '@/lib/finance/money';

import { memo, useCallback, useEffect, useId, useRef, useState } from 'react';
import { FileText, Plus, ChevronDown, X, Loader2 } from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Card, CardContent } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { trpc } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { allowedInvoiceStatuses, type InvoiceStatusValue } from '@/lib/finance/invoice-status';
import { useEntitlements } from '@/components/entitlements-provider';
import { useFinanceLinks } from '@/components/finance/use-finance-links';
import {
  BillingFields,
  validBillingEmail,
  CurrencyField,
  type BillingCurrency,
} from '@/components/finance/billing-fields';
import {
  invoiceRecipientName,
  invoiceTotalLabel,
  type InvoiceTotal,
} from '@/lib/finance/invoice-display';
import { formatWorkspaceDate } from '@/lib/timezone';
import { QueryError } from '@/components/ui/query-error';

const statusConfig: Record<string, { bg: string; label: string }> = {
  DRAFT: { bg: 'bg-muted text-muted-foreground', label: 'Draft' },
  SENT: { bg: 'bg-muted text-foreground', label: 'Sent' },
  PAID: { bg: 'bg-success/10 text-success', label: 'Paid' },
  OVERDUE: { bg: 'bg-destructive/10 text-destructive', label: 'Overdue' },
  CANCELLED: { bg: 'bg-muted text-muted-foreground line-through', label: 'Cancelled' },
};

// Share the desktop tracks so every virtual row aligns with the headings.
const invoiceColumns = (showProject: boolean) =>
  showProject
    ? 'md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_minmax(0,2fr)_minmax(9rem,1fr)_minmax(6rem,2fr)_minmax(6rem,2fr)]'
    : 'md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_minmax(9rem,1fr)_minmax(6rem,2fr)_minmax(6rem,2fr)]';
const mobileLabel = 'mb-1 block text-[11px] font-medium text-muted-foreground md:hidden';

type InvoiceRowData = InvoiceTotal & {
  id: string;
  invoiceNumber: string;
  status: InvoiceStatusValue;
  balance: number;
  dueDate: Date | string;
  client?: { name: string } | null;
  billingName: string | null;
  project: { name: string } | null;
};

export function InvoicesTab() {
  const showProject = useEntitlements().enabledModules.includes('projects');
  const utils = trpc.useUtils();
  const { data: invoices, isLoading, isError, refetch } = trpc.finance.getInvoices.useQuery();
  const [showCreate, setShowCreate] = useState(false);
  const newInvoiceButton = useRef<HTMLButtonElement>(null);

  const { mutate: mutateStatus } = trpc.finance.updateInvoiceStatus.useMutation({
    // Optimistically patch the list cache instead of refetching every invoice.
    onMutate: async ({ id, status }) => {
      await utils.finance.getInvoices.cancel();
      const previous = utils.finance.getInvoices.getData();
      utils.finance.getInvoices.setData(undefined, (old) =>
        old?.map((inv) => (inv.id === id ? { ...inv, status } : inv))
      );
      return { previous };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.previous) {
        utils.finance.getInvoices.setData(undefined, ctx.previous);
      }
    },
    onSettled: () => {
      utils.finance.getFinancialSummary.invalidate();
      utils.finance.getInvoiceById.invalidate();
      utils.dashboard.getStats.invalidate();
      utils.clients.getById.invalidate();
      utils.clients.getAll.invalidate();
    },
  });

  const handleUpdateStatus = useCallback(
    (id: string, status: InvoiceStatusValue) => mutateStatus({ id, status }),
    [mutateStatus]
  );

  // Virtualize against the app's scrollable <main> ancestor so the list can grow
  // without rendering every row (and without a nested scroll container that would
  // clip the per-row status menu).
  const listRef = useRef<HTMLDivElement>(null);
  const scrollElRef = useRef<HTMLElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  useEffect(() => {
    const measure = () => {
      const scrollEl = listRef.current?.closest('main') as HTMLElement | null;
      scrollElRef.current = scrollEl;
      if (scrollEl && listRef.current) {
        setScrollMargin(
          listRef.current.getBoundingClientRect().top -
            scrollEl.getBoundingClientRect().top +
            scrollEl.scrollTop
        );
      }
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [isLoading, showCreate, invoices?.length]);

  // React Compiler intentionally leaves TanStack Virtual in manual mode.
  // eslint-disable-next-line react-hooks/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: invoices?.length ?? 0,
    getScrollElement: () => scrollElRef.current,
    estimateSize: () => 65,
    overscan: 8,
    scrollMargin,
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          {invoices && `${invoices.length} invoice${invoices.length === 1 ? '' : 's'}`}
        </p>
        <button
          ref={newInvoiceButton}
          onClick={() => setShowCreate(true)}
          className="flex items-center gap-1.5 rounded-xl bg-primary px-3.5 py-2 text-xs font-semibold text-primary-foreground transition-all hover:bg-primary-hover active:scale-[0.98]"
        >
          <Plus className="h-3.5 w-3.5" />
          New Invoice
        </button>
      </div>

      {showCreate && (
        <CreateInvoiceForm
          onClose={() => {
            setShowCreate(false);
            newInvoiceButton.current?.focus();
          }}
        />
      )}

      {isError && <QueryError subject="invoices" onRetry={() => void refetch()} />}
      {(!isError || !!invoices?.length) && (
        <Card className="border-border/60">
          <CardContent className="p-0">
            {isLoading ? (
              <div className="p-6 space-y-3">
                {Array.from({ length: 5 }).map((_, i) => (
                  <Skeleton key={i} className="h-14 w-full" />
                ))}
              </div>
            ) : !invoices?.length ? (
              <div className="py-16 text-center">
                <FileText className="mx-auto h-10 w-10 text-muted-foreground/20" />
                <p className="mt-3 text-sm text-muted-foreground">No invoices yet</p>
              </div>
            ) : (
              <div
                role="table"
                aria-label="Invoices"
                aria-rowcount={invoices.length + 1}
                className="divide-y divide-border/60"
              >
                <div
                  role="row"
                  aria-rowindex={1}
                  className={cn(
                    'sr-only gap-3 text-[11px] font-medium uppercase tracking-wider text-muted-foreground md:not-sr-only md:grid md:px-6 md:py-3',
                    invoiceColumns(showProject)
                  )}
                >
                  <div role="columnheader">Invoice</div>
                  <div role="columnheader">Bill to</div>
                  {showProject && <div role="columnheader">Project</div>}
                  <div role="columnheader" className="text-right">
                    Amount
                  </div>
                  <div role="columnheader" className="text-center">
                    Status
                  </div>
                  <div role="columnheader" className="text-right">
                    Due Date
                  </div>
                </div>
                {/* Virtualized rows */}
                <div
                  ref={listRef}
                  role="rowgroup"
                  className="relative"
                  style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
                >
                  {rowVirtualizer.getVirtualItems().map((vi) => {
                    const inv = invoices[vi.index];
                    return (
                      <div
                        key={inv.id}
                        role="presentation"
                        data-index={vi.index}
                        ref={rowVirtualizer.measureElement}
                        className="absolute left-0 top-0 w-full"
                        style={{ transform: `translateY(${vi.start - scrollMargin}px)` }}
                      >
                        <InvoiceRow
                          inv={inv}
                          showProject={showProject}
                          rowIndex={vi.index + 2}
                          onUpdateStatus={handleUpdateStatus}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

const InvoiceRow = memo(function InvoiceRow({
  inv,
  showProject,
  rowIndex,
  onUpdateStatus,
}: {
  inv: InvoiceRowData;
  showProject: boolean;
  rowIndex: number;
  onUpdateStatus: (id: string, status: InvoiceStatusValue) => void;
}) {
  const config = statusConfig[inv.status] || statusConfig.DRAFT;

  return (
    <div
      role="row"
      aria-rowindex={rowIndex}
      className={cn(
        'grid grid-cols-[minmax(0,1fr)_minmax(6rem,0.65fr)] items-center gap-3 border-b border-border/60 bg-card px-4 py-3.5 transition-colors hover:bg-secondary/30 md:px-6',
        invoiceColumns(showProject)
      )}
    >
      <div role="cell" className="min-w-0">
        <p className="font-mono text-sm font-semibold text-foreground wrap-anywhere">
          {inv.invoiceNumber}
        </p>
      </div>
      <div role="cell" className="min-w-0">
        <p className="truncate text-sm text-foreground">{invoiceRecipientName(inv)}</p>
      </div>
      {showProject && (
        <div role="cell" className="col-span-2 min-w-0 md:col-span-1">
          <p className="truncate text-sm text-muted-foreground">{inv.project?.name || '—'}</p>
        </div>
      )}
      <div role="cell" className="col-start-1 min-w-0 md:col-start-auto md:text-right">
        <span aria-hidden className={mobileLabel}>
          Amount
        </span>
        <p className="text-sm font-semibold text-foreground tabular-nums wrap-anywhere">
          {invoiceTotalLabel(inv)}
        </p>
      </div>
      <div role="cell" className="self-center md:text-center">
        <span aria-hidden className={mobileLabel}>
          Status
        </span>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger
            aria-label={`Status for ${inv.invoiceNumber}: ${config.label}`}
            className={cn(
              'inline-flex min-h-8 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring',
              config.bg
            )}
          >
            {config.label}
            <ChevronDown aria-hidden className="h-3 w-3 shrink-0" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="center" className="w-32">
            {allowedInvoiceStatuses(inv.status)
              .filter((status) => status !== 'OVERDUE' || inv.balance > 0)
              .map((status) => (
                <DropdownMenuItem
                  key={status}
                  onClick={() => onUpdateStatus(inv.id, status)}
                  className={cn(
                    'gap-2 px-2 py-1.5 text-xs',
                    inv.status === status && 'bg-secondary font-medium'
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      'h-1.5 w-1.5 shrink-0 rounded-full',
                      status === 'PAID'
                        ? 'bg-success'
                        : status === 'OVERDUE'
                          ? 'bg-destructive'
                          : 'bg-muted-foreground'
                    )}
                  />
                  {statusConfig[status].label}
                </DropdownMenuItem>
              ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div role="cell" className="col-start-1 min-w-0 md:col-start-auto md:text-right">
        <span aria-hidden className={mobileLabel}>
          Due date
        </span>
        <p
          className={cn(
            'text-sm tabular-nums',
            inv.status === 'OVERDUE' ? 'font-medium text-destructive' : 'text-muted-foreground'
          )}
        >
          {formatWorkspaceDate(inv.dueDate, 'UTC')}
        </p>
      </div>
    </div>
  );
});

/* ============================================
   Create Invoice Form
   ============================================ */
export function CreateInvoiceForm({ onClose }: { onClose: () => void }) {
  const fieldId = useId();
  const utils = trpc.useUtils();
  const { canLinkClients, canLinkProjects, clients, projects } = useFinanceLinks();

  const createInvoice = trpc.finance.createInvoice.useMutation({
    onSuccess: () => {
      utils.finance.getInvoices.invalidate();
      utils.clients.getById.invalidate();
      utils.clients.getAll.invalidate();
      onClose();
    },
  });

  const [selectedClient, setClientId] = useState('');
  const clientId = canLinkClients ? selectedClient : '';
  const [billing, setBilling] = useState({ billingName: '', billingEmail: '' });
  const [currency, setCurrency] = useState<BillingCurrency>('USD');
  const hasRecipient = Boolean(
    clientId || (billing.billingName.trim() && validBillingEmail(billing.billingEmail))
  );
  const [projectId, setProjectId] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [notes, setNotes] = useState('');
  const [tax, setTax] = useState('0');
  const [discount, setDiscount] = useState('0');
  const [showLineErrors, setShowLineErrors] = useState(false);
  const [items, setItems] = useState([{ description: '', quantity: 1, rate: 0 }]);

  const addItem = () => setItems([...items, { description: '', quantity: 1, rate: 0 }]);
  const removeItem = (i: number) => setItems(items.filter((_, idx) => idx !== i));
  const updateItem = (i: number, field: string, value: string | number) => {
    const updated = [...items];
    updated[i] = { ...updated[i], [field]: value };
    setItems(updated);
  };

  const amounts = items.map((item) => multiplyMoney(item.quantity, item.rate));
  const totals = invoiceTotals(amounts, Number(tax), Number(discount));
  const { subtotal, total } = totals;
  const adjustmentError =
    Number(tax) < 0 ||
    Number(discount) < 0 ||
    Number(tax) > MAX_MONEY ||
    Number(discount) > MAX_MONEY
      ? 'Tax and discount must be between 0 and 9,999,999,999.99'
      : invoiceTotalsError(totals);

  const lineErrors = items.map((item) => {
    if (!item.description.trim()) return { field: 'description', message: 'Enter a description.' };
    if (item.quantity <= 0) return { field: 'quantity', message: 'Enter a quantity above zero.' };
    if (item.rate <= 0) return { field: 'rate', message: 'Enter a rate above zero.' };
  });

  const handleSubmit = () => {
    if (!hasRecipient || !dueDate || items.length === 0 || adjustmentError) return;
    const first = lineErrors.findIndex(Boolean);
    if (first >= 0) {
      setShowLineErrors(true);
      document.getElementById(`${fieldId}-${first}-${lineErrors[first]?.field}`)?.focus();
      return;
    }
    createInvoice.mutate({
      ...(clientId
        ? { clientId }
        : {
            billingName: billing.billingName.trim(),
            billingEmail: billing.billingEmail.trim() || undefined,
          }),
      currency,
      projectId: (canLinkProjects && projectId) || undefined,
      items: items.map((item, index) => ({
        ...item,
        description: item.description.trim(),
        amount: amounts[index],
      })),
      subtotal,
      tax: totals.tax,
      discount: totals.discount,
      total,
      dueDate: new Date(dueDate),
      notes: notes || undefined,
    });
  };

  return (
    <Card className="border-primary/20">
      <CardContent className="p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-foreground">New Invoice</h3>
          <button
            onClick={onClose}
            aria-label="Close new invoice form"
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div
          className={cn(
            'grid grid-cols-1 gap-3 sm:grid-cols-2',
            canLinkClients && canLinkProjects
              ? 'lg:grid-cols-4'
              : (canLinkClients || canLinkProjects) && 'sm:grid-cols-3'
          )}
        >
          {canLinkClients && (
            <div>
              <label
                htmlFor={`${fieldId}-client`}
                className="block text-xs font-medium text-foreground mb-1"
              >
                Saved client
              </label>
              <StudioSelect
                id={`${fieldId}-client`}
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none"
              >
                <option value="">Enter billing details</option>
                {clients?.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </StudioSelect>
            </div>
          )}
          {canLinkProjects && (
            <div>
              <label
                htmlFor={`${fieldId}-project`}
                className="block text-xs font-medium text-foreground mb-1"
              >
                Project
              </label>
              <StudioSelect
                id={`${fieldId}-project`}
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none"
              >
                <option value="">None</option>
                {projects?.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </StudioSelect>
            </div>
          )}
          <CurrencyField value={currency} onChange={setCurrency} />
          <div>
            <label
              htmlFor={`${fieldId}-due-date`}
              className="block text-xs font-medium text-foreground mb-1"
            >
              Due Date *
            </label>
            <input
              id={`${fieldId}-due-date`}
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none"
            />
          </div>
        </div>

        {!clientId && <BillingFields value={billing} onChange={setBilling} />}
        {/* Line items */}
        <div>
          <label className="block text-xs font-medium text-foreground mb-2">Line Items</label>
          <div className="space-y-2">
            {items.map((item, i) => {
              const error = showLineErrors ? lineErrors[i] : undefined;
              const errorId = `${fieldId}-${i}-error`;
              const inputProps = (field: string, label: string) => ({
                id: `${fieldId}-${i}-${field}`,
                'aria-label': `${label} for line ${i + 1}`,
                'aria-invalid': error?.field === field,
                'aria-describedby': error?.field === field ? errorId : undefined,
              });
              return (
                <div key={i} className="grid grid-cols-12 gap-2 items-center">
                  <input
                    value={item.description}
                    onChange={(e) => updateItem(i, 'description', e.target.value)}
                    {...inputProps('description', 'Description')}
                    placeholder="Description"
                    className="col-span-12 sm:col-span-5 rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                  />
                  <input
                    type="number"
                    value={item.quantity}
                    onChange={(e) => updateItem(i, 'quantity', parseInt(e.target.value) || 0)}
                    {...inputProps('quantity', 'Qty')}
                    placeholder="Qty"
                    className="col-span-3 sm:col-span-2 rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground text-center focus:border-primary focus:outline-none"
                  />
                  <input
                    type="number"
                    step="0.01"
                    value={item.rate || ''}
                    onChange={(e) => updateItem(i, 'rate', parseFloat(e.target.value) || 0)}
                    {...inputProps('rate', 'Rate')}
                    placeholder="Rate"
                    className="col-span-4 sm:col-span-2 rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground text-right focus:border-primary focus:outline-none"
                  />
                  <span className="col-span-3 sm:col-span-2 text-sm font-medium text-foreground text-right tabular-nums">
                    {moneyLabel(amounts[i], currency)}
                  </span>
                  <button
                    onClick={() => removeItem(i)}
                    disabled={items.length === 1}
                    aria-label="Remove line item"
                    title={
                      items.length === 1
                        ? 'An invoice needs at least one line item'
                        : 'Remove line item'
                    }
                    className="col-span-2 sm:col-span-1 flex justify-center text-muted-foreground hover:text-destructive disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:text-muted-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                  {error && (
                    <p id={errorId} role="alert" className="col-span-full text-xs text-destructive">
                      Line {i + 1}. {error.message}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
          <button
            onClick={addItem}
            className="mt-2 flex items-center gap-1 text-xs font-medium text-primary hover:underline"
          >
            <Plus className="h-3 w-3" /> Add line item
          </button>
        </div>

        <InvoiceAdjustments
          tax={tax}
          discount={discount}
          currency={currency}
          onTaxChange={setTax}
          onDiscountChange={setDiscount}
          error={adjustmentError}
        />

        {/* Total */}
        <div className="flex justify-end border-t border-border/60 pt-3">
          <div className="text-right">
            <p className="text-xs text-muted-foreground">
              Subtotal: {moneyLabel(subtotal, currency)}
            </p>
            <p className="text-xs text-muted-foreground">
              Discount: {moneyLabel(-totals.discount, currency)}
            </p>
            <p className="text-xs text-muted-foreground">Tax: {moneyLabel(totals.tax, currency)}</p>
            <p className="text-xs text-muted-foreground">Total</p>
            <p className="font-display text-xl font-bold text-foreground">
              {moneyLabel(total, currency)}
            </p>
          </div>
        </div>

        {/* Notes */}
        <div>
          <label
            htmlFor={`${fieldId}-notes`}
            className="block text-xs font-medium text-foreground mb-1"
          >
            Notes
          </label>
          <input
            id={`${fieldId}-notes`}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Payment terms, notes..."
            className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
        </div>

        {createInvoice.error && (
          <p role="alert" className="text-xs text-destructive">
            {createInvoice.error.message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button
            onClick={onClose}
            className="rounded-xl px-4 py-2 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            Cancel
          </button>
          <button
            onClick={handleSubmit}
            disabled={
              !hasRecipient ||
              !dueDate ||
              items.length === 0 ||
              !!adjustmentError ||
              createInvoice.isPending
            }
            className="flex items-center gap-1.5 rounded-xl bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-40 transition-colors"
          >
            {createInvoice.isPending ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Creating...
              </>
            ) : (
              'Create Invoice'
            )}
          </button>
        </div>
      </CardContent>
    </Card>
  );
}
