import { validPayeeCharacters, payeeCharacterMessage } from '@/lib/pharmacy/accounts/payment-payee';
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { canOpenPharmacyFinance } from '@/lib/pharmacy/finance-access';
import { reachedBranchFilter } from '@/lib/pharmacy/finance-branch-reach';
import { SelectField as StudioSelect } from '@/components/ui/select-field';
import { formatWorkspaceDate, workspaceInstantFromInput } from '@/lib/timezone';
import { browserUuid } from '@/lib/browser-uuid';
import { FinanceDraftForm } from './draft-form';
import { FinancialStatements } from './financial-statements';
import { Suspense } from 'react';
import { MarginComparisonSection } from './margin-comparison';
import { LedgerReportsSection, LedgerReportsLoading, TrueProfitSection } from './ledger-reports';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect, unstable_rethrow } from 'next/navigation';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { tenderTypeLabel } from '@/lib/pharmacy/finance-labels';
import { SectionCard } from '@/components/ui/section-card';
import { ManualPaymentSettingsPanel } from '@/components/pharmacy/counter/manual-payment-settings-panel';
import { KhataReminderSettingsPanel } from '@/components/pharmacy/counter/khata-reminder-settings-panel';
import { DayEndHourPanel } from '@/components/pharmacy/counter/day-end-hour-panel';
import { DiscountMaximumPanel } from '@/components/pharmacy/counter/discount-maximum-panel';
import { BillDiscountSettingPanel } from '@/components/pharmacy/counter/bill-discount-setting-panel';
import { StatusPill } from '@/components/ui/status-pill';
import { SupplierPaymentNotice } from '@/components/pharmacy/supplier-payment-notice';
import {
  pharmacyActionErrorMessage,
  isPharmacyActionForbidden,
  supplierPaymentRefusalNotice,
  PHARMACY_FINANCE_ACCESS_DENIED_MESSAGE,
  PHARMACY_FINANCE_MANAGE_DENIED_MESSAGE,
} from '@/lib/pharmacy/action-error-message';
import {
  isCounterKhataRepayment,
  isNativeApSettlementTransaction,
} from '@/lib/pharmacy/bookkeeping';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { pharmacyBusinessDay, pharmacyBusinessDayOffset } from '@/lib/pharmacy/business-day';
import { pharmacyFinanceRouter } from '@/server/routers/pharmacy-finance';
import { createTRPCContext } from '@/server/trpc';
import { bankLineAmountMinor, financeAmountMinor, type FinanceAmount } from './typed-amount';

export const metadata: Metadata = { title: 'Pharmacy finance' };
const route = '/pharmacy/finance';
const field = (data: FormData, key: string) => String(data.get(key) ?? '').trim();
const inputClass =
  'mt-1 min-h-11 w-full rounded-[var(--radius-sm)] border border-border-default bg-surface-raised px-3 text-sm text-text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const label = (value: string) =>
  value
    .toLowerCase()
    .replaceAll('_', ' ')
    .replace(/^./, (c) => c.toUpperCase());
const money = (minor: number, currency = 'PKR') =>
  `${currency} ${(minor / 100).toLocaleString('en-PK', { minimumFractionDigits: 2 })}`;
/**
 * Staff type a percentage (18); the rule stores a fraction (0.18) as a plain decimal string with up
 * to 6 places (the server's rule). A value the server cannot store (not a number, over 100, or
 * finer than 4 decimal places of a percent) is refused here in plain words, never sent as "1e-7".
 */
type TaxRate = { status: 'OK'; rate: string } | { status: 'REFUSED'; message: string };
const taxRateFromPercent = (value: string): TaxRate => {
  const text = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) {
    return {
      status: 'REFUSED',
      message: 'Enter the tax rate as a percentage, for example 18 or 7.5.',
    };
  }
  const [whole, fraction = ''] = text.split('.');
  const digits = fraction.replace(/0+$/, '');
  if (digits.length > 4) {
    return {
      status: 'REFUSED',
      message: 'The tax rate can have at most 4 decimal places, for example 7.5 or 0.0001.',
    };
  }
  const wholeValue = BigInt(whole);
  if (wholeValue > BigInt(100) || (wholeValue === BigInt(100) && digits !== '')) {
    return { status: 'REFUSED', message: 'The tax rate must be between 0 and 100 percent.' };
  }
  // percent / 100 by moving the decimal point in the digits: no floating point, no exponent form.
  const scale = digits.length + 2;
  const all = `${wholeValue}${digits}`.padStart(scale + 1, '0');
  const integer = all.slice(0, -scale);
  const decimals = all.slice(-scale).replace(/0+$/, '');
  return { status: 'OK', rate: decimals ? `${integer}.${decimals}` : integer };
};
const destination = (
  branchId: string,
  notice: string,
  kind: 'success' | 'error' = 'success',
  draftReference?: string
) => {
  const params = new URLSearchParams({ branch: branchId, notice, kind });
  if (draftReference) params.set('draftReference', draftReference);
  return `${route}?${params}`;
};

async function tenantContext() {
  const actor = await resolveTenantActor();
  if (!actor) return null;
  return createTRPCContext({
    session: actor.session,
    organization: actor.organization,
    support: actor.support,
  });
}

export default async function PharmacyFinancePage({
  searchParams,
}: {
  searchParams: Promise<{
    branch?: string;
    notice?: string;
    kind?: string;
    marginFrom?: string;
    marginTo?: string;
    ledgerFrom?: string;
    ledgerTo?: string;
    ledgerAt?: string;
    ledgerInstant?: string;
    ledgerBy?: string;
    profitBy?: string;
    journalPage?: string;
    draftReference?: string | string[];
  }>;
}) {
  const query = await searchParams;
  const ctx = await tenantContext();
  if (!ctx?.session?.user || !(await canOpenPharmacyFinance(ctx))) {
    return (
      <div className="space-y-6">
        <PageHeader
          eyebrow="Pharmacy operations"
          heading="Finance"
          description="Bookkeeping, reconciliation, close, and tax profile controls."
        />
        <SectionCard title="Permission required">
          <p className="text-sm text-text-muted">Ask your workspace owner for finance access.</p>
        </SectionCard>
      </div>
    );
  }
  const actorId = ctx.session.user.id;
  const isAdmin = ctx.session.user.role === 'ADMIN';
  const organizationId = ctx.entitlements.organizationId;
  const reaches = await reachedBranchFilter(ctx.db, {
    organizationId,
    actorId: ctx.session!.user.id,
  });
  const activeBranches = await ctx.db.pharmacyBranch.findMany({
    where: { organizationId, active: true },
    orderBy: { name: 'asc' },
    select: { id: true, name: true, businessDayEndsAtHistory: true },
  });
  const branches = activeBranches.filter((branch) => reaches(branch.id));
  const branch = branches.find((item) => item.id === query.branch) ?? branches[0] ?? null;
  if (!branch) {
    return (
      <div className="space-y-6">
        <PageHeader
          eyebrow="Pharmacy operations"
          heading="Finance"
          description="Bookkeeping, reconciliation, close, and tax profile controls."
        />
        {activeBranches.length > 0 ? (
          <SectionCard title="No branch assigned to you">
            <p className="text-sm text-text-muted">
              You are not assigned to any branch yet. Ask the owner to assign you to one in Settings{' '}
              {'>'} Branches.
            </p>
          </SectionCard>
        ) : (
          <SectionCard title="Create an active branch first">
            <p className="text-sm text-text-muted">
              Finish pharmacy onboarding before recording branch finance.
            </p>
          </SectionCard>
        )}
      </div>
    );
  }
  const caller = pharmacyFinanceRouter.createCaller(ctx);
  const referenceQuery =
    typeof query.draftReference === 'string' ? query.draftReference.trim() : '';
  const draftReference = referenceQuery.length <= 80 ? referenceQuery : '';
  let workspace: Awaited<ReturnType<typeof caller.workspace>>;
  try {
    workspace = await caller.workspace({
      branchId: branch.id,
      ...(draftReference && { draftReference }),
    });
  } catch (error) {
    const denied = isPharmacyActionForbidden(error);
    return (
      <div className="space-y-6">
        <PageHeader
          eyebrow="Pharmacy operations"
          heading="Finance"
          description="Bookkeeping, reconciliation, close, and tax profile controls."
        />
        <SectionCard title={denied ? 'Finance access required' : 'Finance could not load'}>
          <p className="text-sm text-text-muted">
            {denied
              ? PHARMACY_FINANCE_ACCESS_DENIED_MESSAGE
              : 'Refresh the page. No financial data was changed.'}
          </p>
        </SectionCard>
      </div>
    );
  }

  async function perform(data: FormData): Promise<void>;
  async function perform(data: FormData, inline: true): Promise<{ message: string }>;
  async function perform(data: FormData, inline?: true): Promise<void | { message: string }> {
    'use server';
    const branchId = field(data, 'branchId');
    const action = field(data, 'action');
    const refused = (message: string) =>
      inline && (action === 'post' || action === 'tax')
        ? { message }
        : redirect(destination(branchId || branch.id, message, 'error'));
    // DEV-942: a typed amount the shared reader refuses is explained and nothing is sent.
    const typedAmount = (amount: FinanceAmount) => {
      if (amount.status === 'REFUSED')
        redirect(destination(branchId || branch.id, amount.message, 'error'));
      return amount.minor;
    };
    try {
      const actionCtx = await tenantContext();
      if (!actionCtx?.session?.user || !(await canOpenPharmacyFinance(actionCtx)))
        throw new Error('Finance permission is required.');
      const localNoon = (key: string) =>
        new Date(
          workspaceInstantFromInput(`${field(data, key)}T12:00`, actionCtx.organization?.timezone)
        );
      const actionCaller = pharmacyFinanceRouter.createCaller(actionCtx);
      if (action === 'supplierLimit') {
        const raw = field(data, 'limit');
        const limitMinor = raw === '' ? null : typedAmount(financeAmountMinor(raw));
        const pettyCashAllowanceMinor = typedAmount(financeAmountMinor(field(data, 'allowance')));
        await actionCaller.setSupplierPaymentLimit({
          branchId,
          limitMinor,
          pettyCashAllowanceMinor,
        });
        redirect(destination(branchId, 'Supplier payment approval limit saved.'));
      }
      if (action === 'post') {
        const name = String(data.get('counterpartyName') ?? '');
        if (!validPayeeCharacters(name))
          redirect(destination(branchId, payeeCharacterMessage, 'error'));
        const amount = financeAmountMinor(field(data, 'amount'));
        if (amount.status === 'REFUSED') return refused(amount.message);
        const kind = field(data, 'transactionKind') as
          | 'SUPPLIER_PAYMENT'
          | 'CUSTOMER_RECEIPT'
          | 'EXPENSE'
          | 'PETTY_CASH'
          | 'BANK_DEPOSIT'
          | 'SETTLEMENT'
          | 'VOUCHER'
          | 'CHEQUE';
        const transaction = await actionCaller.post({
          branchId,
          reference: field(data, 'reference'),
          kind,
          currency: field(data, 'currency') as 'USD' | 'PKR',
          amountMinor: amount.minor,
          occurredAt: localNoon('occurredAt'),
          idempotencyKey: browserUuid(),
          counterpartyName: field(data, 'counterpartyName') || undefined,
          memo: field(data, 'memo') || undefined,
          bankReference: field(data, 'bankReference') || undefined,
          chequeNumber: field(data, 'chequeNumber') || undefined,
          chequeDueAt: field(data, 'chequeDueAt') ? localNoon('chequeDueAt') : undefined,
          fundingAccount: field(data, 'fundingAccount') === 'CASH' ? 'CASH' : 'BANK',
          allocations: [],
        });
        redirect(
          destination(
            branchId,
            transaction.status === 'PENDING'
              ? 'Payment draft saved for approval.'
              : 'Transaction posted and journal balanced.',
            'success',
            transaction.status === 'PENDING' ? transaction.reference : undefined
          )
        );
      }
      if (action === 'cancelOutflowDraft') {
        await actionCaller.cancelOutflowDraft({ branchId, draftId: field(data, 'draftId') });
        redirect(destination(branchId, 'Payment draft cancelled.'));
      }
      if (action === 'postSupplierDraft') {
        await actionCaller.postSupplierPaymentDraft({
          branchId,
          draftId: field(data, 'draftId'),
          pin: field(data, 'pin') || undefined,
          approverEmail: field(data, 'approverEmail') || undefined,
        });
        redirect(destination(branchId, 'Transaction posted and journal balanced.'));
      }
      if (action === 'reverse') {
        await actionCaller.reverse({
          branchId,
          transactionId: field(data, 'transactionId'),
          reason: field(data, 'reason'),
          at: new Date(),
          idempotencyKey: browserUuid(),
        });
        redirect(
          destination(branchId, 'Reversal posted. The original entry remains in the audit trail.')
        );
      }
      if (action === 'close') {
        await actionCaller.closePeriod({
          branchId,
          startsAt: field(data, 'startsAt'),
          endsAt: field(data, 'endsAt'),
        });
        redirect(destination(branchId, 'Period closed. Posting into that range is now blocked.'));
      }
      if (action === 'reopen') {
        await actionCaller.reopenPeriod({
          branchId,
          periodId: field(data, 'periodId'),
          reason: field(data, 'reason'),
        });
        redirect(destination(branchId, 'Period reopened with approval evidence.'));
      }
      if (action === 'bank-line') {
        await actionCaller.importBankLine({
          branchId,
          statementRef: field(data, 'statementRef'),
          lineReference: field(data, 'lineReference'),
          bookedAt: localNoon('bookedAt'),
          amountMinor: typedAmount(bankLineAmountMinor(field(data, 'amount'))),
          description: field(data, 'description'),
        });
        redirect(destination(branchId, 'Bank statement line added for matching.'));
      }
      if (action === 'reconcile') {
        await actionCaller.reconcile({
          branchId,
          statementLineId: field(data, 'statementLineId'),
          transactionId: field(data, 'transactionId'),
          amountMinor: typedAmount(financeAmountMinor(field(data, 'amount'))),
        });
        redirect(destination(branchId, 'Bank line matched to the selected transaction.'));
      }
      if (action === 'reconcile-settlement') {
        await actionCaller.reconcile({
          branchId,
          statementLineId: field(data, 'statementLineId'),
          settlementBatchId: field(data, 'settlementBatchId'),
          amountMinor: typedAmount(financeAmountMinor(field(data, 'amount'))),
        });
        redirect(destination(branchId, 'Statement matched to POS settlement receipts.'));
      }
      if (action === 'settlement-batch') {
        await actionCaller.createSettlementBatch({
          branchId,
          reference: field(data, 'reference'),
          provider: field(data, 'provider'),
          tenderType: field(data, 'tenderType') as
            'CARD' | 'WALLET' | 'BANK_TRANSFER' | 'RAAST' | 'JAZZCASH' | 'EASYPAISA',
          businessDate: new Date(`${field(data, 'businessDate')}T12:00:00Z`),
          tenderIds: data.getAll('tenderIds').map(String),
        });
        redirect(destination(branchId, 'POS tenders grouped into a settlement batch.'));
      }
      if (action === 'tax') {
        const taxRate = taxRateFromPercent(field(data, 'rate'));
        if (taxRate.status === 'REFUSED') return refused(taxRate.message);
        const common = {
          priceMode: field(data, 'priceMode') as 'INCLUSIVE' | 'EXCLUSIVE',
          rate: taxRate.rate,
          roundingScale: 2,
          sroReference: field(data, 'sroReference') || undefined,
        };
        await actionCaller.publishTaxProfile({
          branchId,
          name: field(data, 'profileName'),
          effectiveFrom: field(data, 'effectiveFrom'),
          effectiveTo: field(data, 'effectiveTo') || undefined,
          approvalReference: field(data, 'approvalReference'),
          idempotencyKey: browserUuid(),
          rules: [
            { productClass: 'MEDICINE', pctHsCode: field(data, 'medicineHs'), ...common },
            { productClass: 'FRONT_SHOP', pctHsCode: field(data, 'frontShopHs'), ...common },
          ],
        });
        redirect(destination(branchId, 'Approved tax profile version published.'));
      }
      throw new Error('Choose a supported action.');
    } catch (error) {
      // Preserve Next.js control-flow errors without trusting a user/provider-controlled
      // `digest` property as proof that an arbitrary thrown value is a framework error.
      unstable_rethrow(error);
      const message =
        supplierPaymentRefusalNotice(error) ??
        (isPharmacyActionForbidden(error)
          ? PHARMACY_FINANCE_MANAGE_DENIED_MESSAGE
          : pharmacyActionErrorMessage('finance'));
      if (inline && (action === 'post' || action === 'tax')) return { message };
      redirect(
        destination(
          branchId || branch.id,
          message,
          'error',
          branchId === branch.id &&
            (action === 'postSupplierDraft' || action === 'cancelOutflowDraft')
            ? draftReference
            : undefined
        )
      );
    }
  }

  const limit = workspace.supplierPaymentApprovalLimitMinor;
  const now = new Date();
  const timeZone = ctx.organization?.timezone;
  const dated = (value: Date | string) => formatWorkspaceDate(value, timeZone);
  // DEV-958A: the branch's clock, the organisation's zone and the hour the branch's business day
  // ends at (midnight by default: 00:00–04:59 PKT is already the new day there, not in UTC).
  const clock = { timeZone, dayEnd: branch.businessDayEndsAtHistory };
  // The branch's business today: the default business and posting date.
  const today = pharmacyBusinessDay(clock, now);
  // Shared [from, to) posting window in the branch's business days (UTC when it has no zone): it
  // includes today; valuation stays independent.
  const ledgerFrom = query.ledgerFrom ?? pharmacyBusinessDayOffset(clock, -30, now);
  const ledgerTo = query.ledgerTo ?? pharmacyBusinessDayOffset(clock, 1, now);
  type TransactionRow =
    (typeof workspace.transactions)[number] | NonNullable<typeof workspace.pendingDraft>;
  const transactionTable = (items: TransactionRow[], accessibleName: string) => (
    <Table
      containerProps={{
        role: 'region',
        'aria-label': accessibleName,
        tabIndex: 0,
        className: 'focus-visible:outline-2 focus-visible:outline-ring',
      }}
    >
      <TableHeader>
        <TableRow>
          <TableHead>Reference</TableHead>
          <TableHead>Workflow</TableHead>
          <TableHead>Counterparty</TableHead>
          <TableHead className="text-right">Amount</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Action</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((item) => (
          <TableRow key={item.id}>
            <TableCell>{item.reference}</TableCell>
            <TableCell>{label(item.kind)}</TableCell>
            <TableCell>{item.counterpartyName ?? '—'}</TableCell>
            <TableCell className="text-right tabular-nums">
              {money(item.amountMinor, item.currency)}
            </TableCell>
            <TableCell>
              <StatusPill
                status={label(item.status)}
                tone={
                  item.status === 'POSTED'
                    ? 'success'
                    : item.status === 'REVERSED' || item.status === 'CANCELLED'
                      ? 'danger'
                      : 'warning'
                }
              />
            </TableCell>
            <TableCell>
              {item.status === 'PENDING' && item.supplierDraftFunding ? (
                <>
                  <form action={perform} className="grid gap-2">
                    <input type="hidden" name="action" value="postSupplierDraft" />
                    <input type="hidden" name="branchId" value={branch.id} />
                    <input type="hidden" name="draftId" value={item.id} />
                    {!(
                      item.kind === 'SUPPLIER_PAYMENT' && workspace.maySelfApproveSupplierPayment
                    ) && (
                      <>
                        <label className="text-sm">
                          Approving administrator’s email (when required)
                          <Input name="approverEmail" type="email" autoComplete="off" />
                        </label>
                        <label className="text-sm">
                          Administrator approval PIN or code (when required)
                          <Input
                            name="pin"
                            type="password"
                            autoComplete="off"
                            inputMode="numeric"
                            maxLength={8}
                          />
                        </label>
                      </>
                    )}
                    {item.kind === 'SUPPLIER_PAYMENT' && workspace.mayManageAccounts && (
                      <SupplierPaymentNotice
                        id={`supplier-approval-${item.id}`}
                        selfApproval={workspace.maySelfApproveSupplierPayment}
                        source="draft"
                      />
                    )}
                    <Button
                      size="touch"
                      type="submit"
                      disabled={!workspace.mayManageAccounts}
                      aria-describedby={
                        item.kind === 'SUPPLIER_PAYMENT' && workspace.mayManageAccounts
                          ? `supplier-approval-${item.id}`
                          : undefined
                      }
                    >
                      Post payment
                    </Button>
                  </form>
                  {(isAdmin || item.createdByUserId === actorId) && (
                    <Dialog>
                      <DialogTrigger
                        render={
                          <Button
                            size="touch"
                            type="button"
                            variant="outline"
                            disabled={!workspace.mayManageAccounts}
                          />
                        }
                      >
                        Cancel draft
                      </DialogTrigger>
                      <DialogContent>
                        <DialogHeader>
                          <DialogTitle>Cancel payment draft?</DialogTitle>
                          <DialogDescription>
                            {item.reference} will be cancelled permanently.
                          </DialogDescription>
                        </DialogHeader>
                        <form action={perform}>
                          <input type="hidden" name="action" value="cancelOutflowDraft" />
                          <input type="hidden" name="branchId" value={branch.id} />
                          <input type="hidden" name="draftId" value={item.id} />
                          <Button
                            size="touch"
                            type="submit"
                            variant="destructive"
                            disabled={!workspace.mayManageAccounts}
                          >
                            Confirm cancellation
                          </Button>
                        </form>
                      </DialogContent>
                    </Dialog>
                  )}
                </>
              ) : item.status === 'POSTED' && isCounterKhataRepayment(item) ? (
                <span className="text-sm text-text-muted">
                  Counter khata receipt: also settled the khata and drawer, so it is not reversed
                  here.
                </span>
              ) : item.status === 'POSTED' && isNativeApSettlementTransaction(item) ? (
                <span className="text-sm text-text-muted">
                  Supplier expense invoice payment: reverse it through the invoice settlement so the
                  invoice balance stays correct.
                </span>
              ) : item.status === 'POSTED' ? (
                <form action={perform} className="flex min-w-72 gap-2">
                  <input type="hidden" name="action" value="reverse" />
                  <input type="hidden" name="branchId" value={branch.id} />
                  <input type="hidden" name="transactionId" value={item.id} />
                  <Input
                    className="min-h-11"
                    name="reason"
                    required
                    placeholder="Reversal reason"
                  />
                  <Button
                    size="touch"
                    disabled={!workspace.mayManageAccounts}
                    type="submit"
                    variant="destructive"
                  >
                    Reverse
                  </Button>
                </form>
              ) : (
                'Audit retained'
              )}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
  const pendingDraft = workspace.pendingDraft;
  const draftInRecent =
    pendingDraft && workspace.transactions.some((item) => item.id === pendingDraft.id);
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        eyebrow="Pharmacy operations"
        heading="Finance"
        description="Post and allocate money, reconcile the bank, control periods, and publish approved tax versions."
        actions={
          <Link
            href={`/pharmacy/accounts/balance-sheet?${new URLSearchParams({ branch: branch.id })}`}
            className={buttonVariants({ variant: 'secondary', size: 'lg' })}
          >
            Balance sheet
          </Link>
        }
      />
      <SectionCard title="Working branch" eyebrow="Organization scope">
        <form method="get" className="flex flex-wrap items-end gap-3">
          {(
            [
              'ledgerFrom',
              'ledgerTo',
              'ledgerAt',
              'ledgerBy',
              'profitBy',
              'marginFrom',
              'marginTo',
            ] as const
          ).map((key) =>
            query[key] ? <input key={key} type="hidden" name={key} value={query[key]} /> : null
          )}
          <label className="min-w-64 text-sm text-text-body">
            Branch
            <StudioSelect className={inputClass} name="branch" defaultValue={branch.id}>
              {branches.map((item) => (
                <option value={item.id} key={item.id}>
                  {item.name}
                </option>
              ))}
            </StudioSelect>
          </label>
          <Button type="submit" variant="secondary" size="touch">
            Switch branch
          </Button>
        </form>
      </SectionCard>
      <nav aria-label="Jump to a section" className="flex flex-wrap gap-2 text-sm">
        {[
          ['#finance-statements', 'Statements and journal'],
          ['#finance-reports', 'Reports'],
          ['#finance-margin', 'Margin comparison'],
          ['#finance-settings', 'Settings'],
          ['#finance-settlement', 'Settlement and money movement'],
          ['#pending-payment-drafts', 'Find a payment draft'],
          ['#finance-tax', 'Tax profile'],
        ].map(([href, text]) => (
          <a
            key={href}
            href={href}
            className="inline-flex min-h-11 items-center rounded-[var(--radius-sm)] border border-border-default px-3 text-text-body underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            {text}
          </a>
        ))}
      </nav>
      <div id="finance-statements" className="scroll-mt-4">
        <Suspense fallback={<LedgerReportsLoading />}>
          <FinancialStatements
            caller={caller}
            branchId={branch.id}
            from={ledgerFrom}
            to={ledgerTo}
            page={query.journalPage}
            preserved={{
              ledgerAt: query.ledgerAt,
              ledgerInstant: query.ledgerInstant,
              ledgerBy: query.ledgerBy,
              profitBy: query.profitBy,
              marginFrom: query.marginFrom,
              marginTo: query.marginTo,
            }}
            timeZone={timeZone}
            dayEnd={branch.businessDayEndsAtHistory}
          />
        </Suspense>
      </div>
      <div id="finance-reports" className="scroll-mt-4 space-y-6">
        <Suspense
          key={[
            branch.id,
            ledgerFrom,
            ledgerTo,
            query.ledgerAt,
            query.ledgerInstant,
            query.ledgerBy,
          ].join(':')}
          fallback={<LedgerReportsLoading />}
        >
          <LedgerReportsSection
            caller={caller}
            branch={branch}
            from={ledgerFrom}
            to={ledgerTo}
            at={query.ledgerAt}
            valuationInstant={query.ledgerInstant}
            by={query.ledgerBy}
            marginFrom={query.marginFrom}
            marginTo={query.marginTo}
            profitBy={query.profitBy}
            timeZone={timeZone}
          />
        </Suspense>
        <Suspense
          key={[branch.id, ledgerFrom, ledgerTo, query.profitBy].join(':')}
          fallback={
            <SectionCard title="True profit" titleLevel={2}>
              <p role="status" className="text-sm text-text-muted">
                Loading true profit from posted landed cost… No financial data is being changed.
              </p>
            </SectionCard>
          }
        >
          <TrueProfitSection
            caller={caller}
            branch={branch}
            from={ledgerFrom}
            to={ledgerTo}
            by={query.profitBy}
            preserved={{
              ledgerFrom: query.ledgerFrom,
              ledgerTo: query.ledgerTo,
              ledgerAt: query.ledgerAt,
              ledgerBy: query.ledgerBy,
              marginFrom: query.marginFrom,
              marginTo: query.marginTo,
            }}
            timeZone={timeZone}
          />
        </Suspense>
      </div>
      <div id="finance-margin" className="scroll-mt-4">
        <Suspense
          fallback={
            <SectionCard title="Gross-margin comparison" titleLevel={2}>
              <p role="status">Loading posted ledger comparison…</p>
            </SectionCard>
          }
        >
          <MarginComparisonSection
            caller={caller}
            branch={branch}
            from={query.marginFrom}
            to={query.marginTo}
            ledgerFrom={query.ledgerFrom}
            ledgerTo={query.ledgerTo}
            ledgerAt={query.ledgerAt}
            ledgerBy={query.ledgerBy}
            profitBy={query.profitBy}
            timeZone={timeZone}
          />
        </Suspense>
      </div>
      {query.notice ? (
        <div
          role={query.kind === 'error' ? 'alert' : 'status'}
          className={`rounded-[var(--radius-sm)] border p-4 text-sm ${query.kind === 'error' ? 'border-destructive bg-destructive-subtle text-destructive-foreground' : 'border-success bg-success-subtle text-success-foreground'}`}
        >
          {query.notice}
        </div>
      ) : null}
      {!workspace.mayManageAccounts && (
        <SectionCard title="View-only finance access">
          <p className="text-sm text-text-muted">{PHARMACY_FINANCE_MANAGE_DENIED_MESSAGE}</p>
        </SectionCard>
      )}
      {isAdmin && (
        <div id="finance-settings" className="scroll-mt-4 space-y-6">
          <ManualPaymentSettingsPanel key={branch.id} branchId={branch.id} />
          <KhataReminderSettingsPanel key={`khata-reminders-${branch.id}`} branchId={branch.id} />
          <DiscountMaximumPanel key={`discount-maximum-${branch.id}`} branchId={branch.id} />
          <DayEndHourPanel key={`day-end-hour-${branch.id}`} branchId={branch.id} />
          <BillDiscountSettingPanel key={`bill-discount-${branch.id}`} branchId={branch.id} />
          <SectionCard title="Supplier payment approval">
            <form action={perform} className="grid gap-3">
              <input type="hidden" name="branchId" value={branch.id} />
              <input type="hidden" name="action" value="supplierLimit" />
              <label className="text-sm">
                Supplier payments above this amount need an administrator’s approval.
                <Input
                  type="number"
                  name="limit"
                  min="0"
                  step="0.01"
                  defaultValue={limit == null ? '' : (limit / 100).toFixed(2)}
                />
              </label>
              <p className="text-sm text-text-muted">
                Leave empty for no daily limit. The limit applies to each payee in the reporting
                currency. Other currencies always need administrator approval.
              </p>
              <label className="text-sm">
                Daily petty-cash allowance per recorder at each branch
                <Input
                  type="number"
                  name="allowance"
                  min="0"
                  required
                  step="0.01"
                  defaultValue={((workspace.pettyCashAllowanceMinor ?? 0) / 100).toFixed(2)}
                />
              </label>
              <Button size="touch" disabled={!workspace.mayManageAccounts} type="submit">
                Save approval limit
              </Button>
            </form>
          </SectionCard>
        </div>
      )}
      <div id="finance-settlement" className="scroll-mt-4">
        <SectionCard
          title="Create POS settlement batch"
          eyebrow="Card · Raast · wallet · bank transfer"
        >
          {workspace.settlementCandidates.length ? (
            <form action={perform} className="grid gap-4 md:grid-cols-3">
              <input type="hidden" name="action" value="settlement-batch" />
              <input type="hidden" name="branchId" value={branch.id} />
              <label className="text-sm text-text-body">
                Batch reference
                <Input
                  className="mt-1 min-h-11"
                  name="reference"
                  required
                  placeholder="SET-2026-001"
                />
              </label>
              <label className="text-sm text-text-body">
                Provider
                <Input
                  className="mt-1 min-h-11"
                  name="provider"
                  required
                  placeholder="Bank or wallet provider"
                />
              </label>
              <label className="text-sm text-text-body">
                Business date
                <Input
                  className="mt-1 min-h-11"
                  name="businessDate"
                  type="date"
                  required
                  defaultValue={today}
                />
              </label>
              <label className="text-sm text-text-body">
                Tender type
                <StudioSelect className={inputClass} name="tenderType">
                  <option value="CARD">Card</option>
                  <option value="WALLET">Wallet</option>
                  <option value="BANK_TRANSFER">Bank transfer</option>
                  <option value="RAAST">Raast</option>
                  <option value="JAZZCASH">JazzCash</option>
                  <option value="EASYPAISA">Easypaisa</option>
                </StudioSelect>
              </label>
              <fieldset className="space-y-2 md:col-span-2">
                <legend className="text-sm text-text-body">Unsettled POS tenders</legend>
                {workspace.settlementCandidates.map((tender) => (
                  <label
                    className="flex min-h-11 items-center gap-3 rounded-[var(--radius-sm)] border border-border-subtle px-3 text-sm"
                    key={tender.id}
                  >
                    <input name="tenderIds" type="checkbox" value={tender.id} />
                    <span>
                      Receipt {tender.sale.receiptNumber ?? 'pending'} · {label(tender.type)} ·{' '}
                      {tender.provider ? tenderTypeLabel(tender.provider) : 'Direct'} ·{' '}
                      {money(tender.amountMinor)}
                      {tender.payerName ? ` · ${tender.payerName}` : ''}
                      {tender.providerRef
                        ? ` · Ref ${tender.providerRef}`
                        : tender.referenceSkipped
                          ? ' · Reference skipped'
                          : ''}
                    </span>
                  </label>
                ))}
              </fieldset>
              <Button
                size="touch"
                disabled={!workspace.mayManageAccounts}
                className="md:col-span-3"
                type="submit"
              >
                Create settlement batch
              </Button>
            </form>
          ) : (
            <p className="text-sm text-text-muted">
              No unsettled electronic POS tenders. Card, wallet, or bank-transfer sales appear here
              automatically.
            </p>
          )}
          {workspace.settlementBatches.length ? (
            <div className="mt-5 space-y-2">
              {workspace.settlementBatches.map((batch) => (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-border-subtle p-3"
                  key={batch.id}
                >
                  <span className="text-sm text-text-strong">
                    {batch.reference} · {batch.provider} · {batch.tenders.length} tenders
                  </span>
                  <span className="tabular-nums text-sm text-text-muted">
                    {money(batch.expectedMinor)} · Matched {money(batch.settledMinor ?? 0)}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </SectionCard>
        <div className="grid gap-6 xl:grid-cols-2">
          <SectionCard title="Record money movement" eyebrow="Cash and bank">
            <FinanceDraftForm
              key={branch.id}
              performAction={perform}
              className="grid gap-4 sm:grid-cols-2"
            >
              <input type="hidden" name="action" value="post" />
              <input type="hidden" name="branchId" value={branch.id} />
              <label className="text-sm text-text-body">
                Workflow
                <StudioSelect className={inputClass} name="transactionKind" required>
                  {[
                    'SUPPLIER_PAYMENT',
                    'CUSTOMER_RECEIPT',
                    'EXPENSE',
                    'PETTY_CASH',
                    'BANK_DEPOSIT',
                    'SETTLEMENT',
                    'VOUCHER',
                    'CHEQUE',
                  ].map((kind) => (
                    <option key={kind} value={kind}>
                      {label(kind)}
                    </option>
                  ))}
                </StudioSelect>
              </label>
              <label className="text-sm text-text-body">
                Currency
                <StudioSelect
                  name="currency"
                  defaultValue={ctx.organization?.currency === 'USD' ? 'USD' : 'PKR'}
                >
                  <option value="PKR">PKR</option>
                  <option value="USD">USD</option>
                </StudioSelect>
              </label>
              <label className="text-sm text-text-body">
                Reference
                <Input
                  className="mt-1 min-h-11"
                  name="reference"
                  required
                  placeholder="PV-2026-001"
                />
              </label>
              <label className="text-sm text-text-body">
                Amount in selected currency
                <Input
                  className="mt-1 min-h-11"
                  name="amount"
                  required
                  type="number"
                  min="0.01"
                  step="0.01"
                />
              </label>
              <label className="text-sm text-text-body">
                Posting date
                <Input
                  className="mt-1 min-h-11"
                  name="occurredAt"
                  required
                  type="date"
                  defaultValue={today}
                />
              </label>
              <label className="text-sm text-text-body">
                Counterparty name
                <Input
                  className="mt-1 min-h-11"
                  name="counterpartyName"
                  placeholder="Supplier or customer"
                />
              </label>
              <label className="text-sm text-text-body">
                Pay from / receive into
                <StudioSelect className={inputClass} name="fundingAccount">
                  <option value="BANK">Bank</option>
                  <option value="CASH">Cash / petty cash</option>
                </StudioSelect>
              </label>
              <label className="text-sm text-text-body">
                Bank reference
                <Input className="mt-1 min-h-11" name="bankReference" />
              </label>
              <label className="text-sm text-text-body">
                Cheque number (cheque only)
                <Input className="mt-1 min-h-11" name="chequeNumber" />
              </label>
              <label className="text-sm text-text-body">
                Cheque due date
                <Input className="mt-1 min-h-11" name="chequeDueAt" type="date" />
              </label>
              <label className="text-sm text-text-body sm:col-span-2">
                Memo
                <Input className="mt-1 min-h-11" name="memo" />
              </label>
              <Button
                size="touch"
                disabled={!workspace.mayManageAccounts}
                className="sm:col-span-2"
                type="submit"
              >
                Post transaction
              </Button>
            </FinanceDraftForm>
          </SectionCard>
          <SectionCard title="Close accounting period" eyebrow="Controlled close">
            <form action={perform} className="grid gap-4 sm:grid-cols-2">
              <input type="hidden" name="action" value="close" />
              <input type="hidden" name="branchId" value={branch.id} />
              <label className="text-sm text-text-body">
                Period starts
                <Input className="mt-1 min-h-11" type="date" name="startsAt" required />
              </label>
              <label className="text-sm text-text-body">
                Period ends (exclusive)
                <Input className="mt-1 min-h-11" type="date" name="endsAt" required />
              </label>
              <Button
                size="touch"
                disabled={!workspace.mayManageAccounts}
                className="sm:col-span-2"
                type="submit"
                variant="destructive"
              >
                Close period
              </Button>
            </form>
            <div className="mt-5 space-y-3">
              {workspace.periods.length ? (
                workspace.periods.map((period) => (
                  <div
                    key={period.id}
                    className="rounded-[var(--radius-sm)] border border-border-subtle p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm text-text-strong">
                        {dated(period.startsAt)} – {dated(period.endsAt)}
                      </span>
                      <StatusPill
                        status={label(period.status)}
                        tone={period.status === 'CLOSED' ? 'warning' : 'success'}
                      />
                    </div>
                    {period.status === 'CLOSED' ? (
                      isAdmin && (
                        <form action={perform} className="mt-3 flex flex-wrap gap-2">
                          <input type="hidden" name="action" value="reopen" />
                          <input type="hidden" name="branchId" value={branch.id} />
                          <input type="hidden" name="periodId" value={period.id} />
                          <Input
                            className="min-h-11 flex-1"
                            name="reason"
                            required
                            placeholder="Reason for controlled reopen"
                          />
                          <Button
                            size="touch"
                            disabled={!workspace.mayManageAccounts}
                            type="submit"
                            variant="secondary"
                          >
                            Reopen
                          </Button>
                        </form>
                      )
                    ) : (
                      <p className="mt-2 text-xs text-text-muted">
                        Reopened: {period.reopenReason}
                      </p>
                    )}
                  </div>
                ))
              ) : (
                <p className="text-sm text-text-muted">
                  No closed periods yet. Close a completed date range to prevent back-posting.
                </p>
              )}
            </div>
          </SectionCard>
        </div>
      </div>
      <SectionCard
        id="pending-payment-drafts"
        title="Find a pending payment draft"
        className="space-y-4"
      >
        <form
          action={`${route}#pending-payment-drafts`}
          method="get"
          className="flex flex-wrap items-end gap-3"
        >
          <input type="hidden" name="branch" value={branch.id} />
          <label className="w-full min-w-0 space-y-1 text-sm sm:w-72">
            <span>Exact payment reference</span>
            <Input name="draftReference" required maxLength={80} defaultValue={draftReference} />
          </label>
          <Button size="touch" type="submit" variant="outline">
            Find draft
          </Button>
        </form>
        {pendingDraft && !draftInRecent ? (
          transactionTable([pendingDraft], 'Pending payment draft result')
        ) : referenceQuery ? (
          <p role="status" className="text-sm text-text-muted">
            {draftInRecent
              ? 'This draft is in Recent transactions below.'
              : 'No pending payment draft with that reference in this branch.'}
          </p>
        ) : (
          <p className="text-sm text-text-muted">
            Use the payment reference to find a draft, even if its date is outside Recent
            transactions.
          </p>
        )}
      </SectionCard>
      <SectionCard title="Recent transactions" eyebrow="Balanced shared journal">
        {workspace.transactions.length ? (
          transactionTable(workspace.transactions, 'Recent transactions')
        ) : (
          <p className="p-5 text-sm text-text-muted">
            No transactions yet. Use “Record money movement” to post the first balanced entry.
          </p>
        )}
      </SectionCard>
      <div className="grid gap-6 xl:grid-cols-2">
        <SectionCard title="Bank reconciliation" eyebrow="Statement matching">
          {workspace.bankLines.some((line) => line.status === 'UNMATCHED') &&
          workspace.settlementBatches.some(
            (batch) => (batch.settledMinor ?? 0) < batch.expectedMinor
          ) ? (
            <form action={perform} className="mb-5 grid gap-3">
              <input type="hidden" name="action" value="reconcile-settlement" />
              <input type="hidden" name="branchId" value={branch.id} />
              <label className="text-sm">
                Bank or wallet statement line
                <StudioSelect className={inputClass} name="statementLineId" required>
                  {workspace.bankLines
                    .filter((line) => line.status === 'UNMATCHED' && line.amountMinor > 0)
                    .map((line) => (
                      <option key={line.id} value={line.id}>
                        {line.lineReference} · {money(line.amountMinor)}
                      </option>
                    ))}
                </StudioSelect>
              </label>
              <label className="text-sm">
                POS settlement batch
                <StudioSelect className={inputClass} name="settlementBatchId" required>
                  {workspace.settlementBatches
                    .filter((batch) => (batch.settledMinor ?? 0) < batch.expectedMinor)
                    .map((batch) => (
                      <option key={batch.id} value={batch.id}>
                        {batch.reference} · {label(batch.tenderType)} · Expected{' '}
                        {money(batch.expectedMinor)} · Remaining{' '}
                        {money(batch.expectedMinor - (batch.settledMinor ?? 0))}
                      </option>
                    ))}
                </StudioSelect>
              </label>
              <label className="text-sm">
                Amount to match (PKR)
                <Input
                  className="mt-1 min-h-11"
                  name="amount"
                  type="number"
                  min="0.01"
                  step="0.01"
                  required
                />
              </label>
              <Button size="touch" disabled={!workspace.mayManageAccounts} type="submit">
                Match POS settlement to statement
              </Button>
            </form>
          ) : null}
          <form action={perform} className="grid gap-3 sm:grid-cols-2">
            <input type="hidden" name="action" value="bank-line" />
            <input type="hidden" name="branchId" value={branch.id} />
            <label className="text-sm">
              Statement reference
              <Input className="mt-1 min-h-11" name="statementRef" required />
            </label>
            <label className="text-sm">
              Line reference
              <Input className="mt-1 min-h-11" name="lineReference" required />
            </label>
            <label className="text-sm">
              Booked date
              <Input className="mt-1 min-h-11" name="bookedAt" type="date" required />
            </label>
            <label className="text-sm">
              Amount (PKR)
              <Input className="mt-1 min-h-11" name="amount" type="number" step="0.01" required />
            </label>
            <label className="text-sm sm:col-span-2">
              Bank description
              <Input className="mt-1 min-h-11" name="description" required />
            </label>
            <Button
              size="touch"
              disabled={!workspace.mayManageAccounts}
              type="submit"
              variant="secondary"
              className="sm:col-span-2"
            >
              Add statement line
            </Button>
          </form>
          {workspace.bankLines.length &&
          workspace.transactions.filter((t) => t.status === 'POSTED').length ? (
            <form action={perform} className="mt-5 grid gap-3">
              <input type="hidden" name="action" value="reconcile" />
              <input type="hidden" name="branchId" value={branch.id} />
              <label className="text-sm">
                Unmatched bank line
                <StudioSelect className={inputClass} name="statementLineId">
                  {workspace.bankLines
                    .filter((line) => line.status === 'UNMATCHED')
                    .map((line) => (
                      <option key={line.id} value={line.id}>
                        {line.lineReference} · {money(Math.abs(line.amountMinor))}
                      </option>
                    ))}
                </StudioSelect>
              </label>
              <label className="text-sm">
                Posted transaction
                <StudioSelect className={inputClass} name="transactionId">
                  {workspace.transactions
                    .filter((t) => t.status === 'POSTED')
                    .map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.reference} · {money(t.amountMinor, t.currency)}
                      </option>
                    ))}
                </StudioSelect>
              </label>
              <label className="text-sm">
                Amount to match
                <Input
                  className="mt-1 min-h-11"
                  name="amount"
                  type="number"
                  min="0.01"
                  step="0.01"
                  required
                />
              </label>
              <Button size="touch" disabled={!workspace.mayManageAccounts} type="submit">
                Match selected records
              </Button>
            </form>
          ) : (
            <p className="mt-5 text-sm text-text-muted">
              Add a statement line and post a transaction before matching.
            </p>
          )}
        </SectionCard>
        <SectionCard
          id="finance-tax"
          title={isAdmin ? 'Publish tax profile' : 'Tax profiles'}
          eyebrow="Tax · Accountant approval"
        >
          <a
            href={`/pharmacy/accounts/tax-profile-review?${new URLSearchParams({ branch: branch.id })}`}
            className="mb-5 inline-flex min-h-11 items-center text-sm text-primary underline underline-offset-4 hover:text-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Review recorded tax profile versions
          </a>
          {isAdmin && (
            <FinanceDraftForm
              key={branch.id}
              performAction={perform}
              className="grid gap-3 sm:grid-cols-2"
            >
              <input type="hidden" name="action" value="tax" />
              <input type="hidden" name="branchId" value={branch.id} />
              <label className="text-sm">
                Profile name
                <Input className="mt-1 min-h-11" name="profileName" required />
              </label>
              <label className="text-sm">
                Accountant approval reference
                <Input className="mt-1 min-h-11" name="approvalReference" required />
              </label>
              <label className="text-sm">
                Effective from
                <Input className="mt-1 min-h-11" name="effectiveFrom" type="date" required />
              </label>
              <label className="text-sm">
                Effective to (optional)
                <Input className="mt-1 min-h-11" name="effectiveTo" type="date" />
              </label>
              <label className="text-sm">
                Medicine PCT / HS code
                <Input className="mt-1 min-h-11" name="medicineHs" required />
              </label>
              <label className="text-sm">
                Front-shop PCT / HS code
                <Input className="mt-1 min-h-11" name="frontShopHs" required />
              </label>
              <label className="text-sm">
                Tax rate (%)
                <Input
                  className="mt-1 min-h-11"
                  name="rate"
                  required
                  inputMode="decimal"
                  placeholder="18"
                />
              </label>
              <label className="text-sm">
                Price mode
                <StudioSelect className={inputClass} name="priceMode">
                  <option value="INCLUSIVE">Tax inclusive</option>
                  <option value="EXCLUSIVE">Tax exclusive</option>
                </StudioSelect>
              </label>
              <label className="text-sm sm:col-span-2">
                SRO reference (always provisional)
                <Input className="mt-1 min-h-11" name="sroReference" />
                <span className="mt-1 block text-xs text-text-muted">
                  Verify against the final gazette before operational use.
                </span>
              </label>
              <Button
                size="touch"
                disabled={!workspace.mayManageAccounts}
                type="submit"
                className="sm:col-span-2"
              >
                Publish approved version
              </Button>
            </FinanceDraftForm>
          )}
          <div className="mt-5 space-y-2">
            {workspace.taxProfiles.length ? (
              workspace.taxProfiles.map((profile) => (
                <div
                  key={profile.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-border-subtle p-3"
                >
                  <span className="text-sm text-text-strong">
                    v{profile.versionNumber} · {profile.name} · {dated(profile.effectiveFrom)}
                  </span>
                  <StatusPill
                    status={label(profile.status)}
                    tone={profile.status === 'PUBLISHED' ? 'success' : 'neutral'}
                  />
                </div>
              ))
            ) : (
              <p className="text-sm text-text-muted">
                No tax profile is active. Publish an accountant-approved, effective-dated version
                before taxable sales.
              </p>
            )}
          </div>
        </SectionCard>
      </div>
    </div>
  );
}
