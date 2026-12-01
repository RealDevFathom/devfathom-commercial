import { postDueRecurringExpenses } from '@/lib/finance/recurring-expense-posting';
import {
  recurringIntervalLabel,
  recurringBillingDay,
  recurringInterval,
  rollForwardDueDate,
} from '@/lib/finance/recurring-expense';
import {
  workspaceDateRange,
  workspaceMonthRange,
  workspaceToday,
  workspaceTimezone,
} from '@/lib/timezone';
import { z } from 'zod';
import { Prisma } from '@/generated/prisma/client';
import { format } from 'date-fns';
import { router, adminProcedure } from '../trpc';
import { logActivity } from '../activity';
import { emitEvent } from '@/lib/webhooks';
import { TRPCError } from '@trpc/server';
import { assertInOrganization, workspaceId } from '../org-refs';
import { sendEmail, templates, appUrl } from '@/lib/email';
import {
  fromCurrencyGroups,
  diffByCurrency,
  sumByCurrency,
  currenciesPresent,
  moneyLabel,
  type CurrencyAmount,
} from '@/lib/finance/currency';
import { invoiceTotals, invoiceTotalsError } from '@/lib/finance/invoice-totals';
import { createWithNextInvoiceNumber } from '@/lib/finance/invoice-number';
import { invoiceStatusTransitionError, invoiceStatusUpdate } from '@/lib/finance/invoice-status';
import { paymentLedgerDeleteError, paymentLedgerUpdateError } from '@/lib/finance/payment-ledger';
import {
  isPersistableMoney,
  MAX_MONEY,
  multiplyMoney,
  roundMoney,
  sumMoney,
} from '@/lib/finance/money';

type OutstandingInvoiceGroup = {
  currency: string;
  amount: unknown;
  count: bigint | number;
};

export function getOutstandingInvoiceGroups(db: { $queryRaw<T>(query: Prisma.Sql): Promise<T> }) {
  return db.$queryRaw<OutstandingInvoiceGroup[]>(Prisma.sql`
    SELECT i.currency::text AS currency,
           SUM(GREATEST(i.total - COALESCE(p.paid, 0), 0)) AS amount,
           COUNT(*) AS count
      FROM invoices AS i
      LEFT JOIN (
        SELECT "invoiceId", SUM(amount) AS paid
          FROM payments
         GROUP BY "invoiceId"
      ) AS p ON p."invoiceId" = i.id
     WHERE i.status IN ('SENT', 'OVERDUE')
     GROUP BY i.currency
     ORDER BY i.currency
  `);
}

// Monthly-equivalent multiplier for a recurring expense's billing interval, so an
// ongoing subscription's run-rate can be folded into burn/profit (FIN-05).
const RECURRING_MONTHLY_FACTOR: Record<string, number> = {
  monthly: 1,
  quarterly: 1 / 3,
  yearly: 1 / 12,
};

// Money columns (transaction.amount, invoice totals, etc.) are Decimal(12,2), so the
// largest value Postgres will accept is 9,999,999,999.99. Bound amounts here so an
// oversized input fails as a clean validation error instead of a raw DB 500.
const MONEY_MAX_MESSAGE = 'Amount must be 9,999,999,999.99 or less';
const positiveMoney = () => z.number().positive().max(MAX_MONEY, MONEY_MAX_MESSAGE);
const nonNegativeMoney = () => z.number().nonnegative().max(MAX_MONEY, MONEY_MAX_MESSAGE);
// An amount stored as entered (a transaction, payment or recurring charge) must be
// whole cents: Postgres would silently round 0.001 to a stored 0.00 (N9.8). Invoice
// unit rates, tax and discount keep positiveMoney/nonNegativeMoney because the
// server derives and rounds the stored invoice figures from them.
const storedMoney = () => positiveMoney().multipleOf(0.01, 'Amount must be in whole cents');

function assertDerivedInvoiceMoney(
  items: Array<{ amount: number }>,
  subtotal: number,
  total: number
): void {
  if (
    items.some((item) => !isPersistableMoney(item.amount)) ||
    !isPersistableMoney(subtotal) ||
    !isPersistableMoney(total)
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Derived invoice amount exceeds the allowed range',
    });
  }
}

export const createInvoiceInputSchema = z.object({
  clientId: z.string(),
  projectId: z.string().optional(),
  items: z
    .array(
      z.object({
        description: z.string(),
        quantity: z.number().positive().max(1_000_000),
        rate: positiveMoney(),
        amount: nonNegativeMoney(),
      })
    )
    .min(1, 'Invoice must have at least one line item')
    .max(1_000, 'Invoice must have 1,000 line items or fewer'),
  subtotal: nonNegativeMoney(),
  tax: nonNegativeMoney().default(0),
  discount: nonNegativeMoney().default(0),
  total: nonNegativeMoney(),
  currency: z.enum(['USD', 'PKR']).default('USD'),
  dueDate: z.date(),
  notes: z.string().optional(),
});

// Round to 2 decimal places (cents). Used to derive invoice money server-side so
// caller-supplied subtotal/total are never trusted (FIN-01).
const round2 = roundMoney;

// IMP-FIN-04: money is Decimal(12,2), so a partial payment can legitimately pay an
// invoice off to the exact cent. Compare paid-vs-total with a half-cent tolerance
// so a sub-cent float artifact never tips an exact payoff into "overpayment" — and
// never leaves a fully-paid invoice a hair short of PAID.
const PAYMENT_EPSILON = 0.005;

function idempotencyConflict() {
  return new TRPCError({
    code: 'CONFLICT',
    message: 'This payment key was already used for a different payment. Reload and try again.',
  });
}

export const financeRouter = router({
  getTransactions: adminProcedure
    .input(
      z.object({
        type: z.enum(['INCOME', 'EXPENSE']).optional(),
        startDate: z.date().optional(),
        endDate: z.date().optional(),
        category: z.string().optional(),
        limit: z.number().min(1).max(100).default(50),
        cursor: z.string().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const where: Record<string, unknown> = {};
      if (input.type) where.type = input.type;
      if (input.category) where.category = input.category;
      if (input.startDate || input.endDate) {
        where.date = {
          ...(input.startDate && { gte: input.startDate }),
          ...(input.endDate && { lte: input.endDate }),
        };
      }

      return ctx.db.transaction.findMany({
        where,
        include: {
          project: { select: { id: true, name: true } },
          client: { select: { id: true, name: true } },
        },
        orderBy: { date: 'desc' },
        take: input.limit,
        ...(input.cursor && { cursor: { id: input.cursor }, skip: 1 }),
      });
    }),

  createTransaction: adminProcedure
    .input(
      z.object({
        type: z.enum(['INCOME', 'EXPENSE']),
        amount: storedMoney(),
        currency: z.enum(['USD', 'PKR']).default('USD'),
        category: z
          .enum([
            'SALARIES',
            'SUBSCRIPTIONS',
            'OFFICE',
            'MARKETING',
            'HOSTING',
            'SOFTWARE',
            'HARDWARE',
            'TRAVEL',
            'UTILITIES',
            'MISCELLANEOUS',
          ])
          .optional(),
        description: z.string().min(1),
        projectId: z.string().optional(),
        clientId: z.string().optional(),
        date: z.date(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const orgId = workspaceId(ctx);
      await assertInOrganization(ctx.db.client, orgId, [input.clientId]);
      await assertInOrganization(ctx.db.project, orgId, [input.projectId]);
      return ctx.db.transaction.create({
        data: {
          ...input,
          projectId: input.projectId || null,
          clientId: input.clientId || null,
          category: input.category || null,
        },
      });
    }),

  updateTransaction: adminProcedure
    .input(
      z.object({
        id: z.string(),
        type: z.enum(['INCOME', 'EXPENSE']).optional(),
        amount: storedMoney().optional(),
        description: z.string().min(1).optional(),
        category: z
          .enum([
            'SALARIES',
            'SUBSCRIPTIONS',
            'OFFICE',
            'MARKETING',
            'HOSTING',
            'SOFTWARE',
            'HARDWARE',
            'TRAVEL',
            'UTILITIES',
            'MISCELLANEOUS',
          ])
          .nullable()
          .optional(),
        projectId: z.string().nullable().optional(),
        clientId: z.string().nullable().optional(),
        date: z.date().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...data } = input;
      const existing = await ctx.db.transaction.findUnique({
        where: { id },
        select: { paymentId: true, type: true, amount: true, date: true },
      });
      if (!existing) throw new TRPCError({ code: 'NOT_FOUND', message: 'Transaction not found' });
      // DEV-166: a payment-posted INCOME row only changes through its payment.
      const lockedError = paymentLedgerUpdateError(existing, data);
      if (lockedError) throw new TRPCError({ code: 'BAD_REQUEST', message: lockedError });
      const orgId = workspaceId(ctx);
      await assertInOrganization(ctx.db.client, orgId, [data.clientId]);
      await assertInOrganization(ctx.db.project, orgId, [data.projectId]);
      return ctx.db.transaction.update({ where: { id }, data });
    }),

  deleteTransaction: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.db.transaction.findUnique({
        where: { id: input.id },
        select: { paymentId: true },
      });
      if (!existing) throw new TRPCError({ code: 'NOT_FOUND', message: 'Transaction not found' });
      const lockedError = paymentLedgerDeleteError(existing);
      if (lockedError) throw new TRPCError({ code: 'BAD_REQUEST', message: lockedError });
      return ctx.db.transaction.delete({ where: { id: input.id } });
    }),

  getInvoices: adminProcedure
    .input(
      z
        .object({
          limit: z.number().min(1).max(1000).optional(),
          cursor: z.string().optional(),
        })
        .optional()
    )
    .query(async ({ ctx, input }) => {
      const invoices = await ctx.db.invoice.findMany({
        include: {
          client: { select: { id: true, name: true, logo: true } },
          project: { select: { id: true, name: true } },
          // IMP-FIN-04: ship the payments alongside each invoice so the list can
          // show paid/balance without an N+1 of per-row fetches.
          payments: { orderBy: { paidAt: 'desc' } },
        },
        orderBy: { createdAt: 'desc' },
        take: input?.limit ? Math.min(input.limit, 1000) : undefined,
        ...(input?.cursor && { cursor: { id: input.cursor }, skip: 1 }),
      });

      // Derive paid/balance server-side (round2) so the client never re-sums money.
      return invoices.map((inv) => {
        const amountPaid = round2(inv.payments.reduce((s, p) => s + Number(p.amount), 0));
        return { ...inv, amountPaid, balance: round2(Number(inv.total) - amountPaid) };
      });
    }),

  getInvoiceById: adminProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const invoice = await ctx.db.invoice.findUnique({
        where: { id: input.id },
        include: {
          client: { include: { contacts: { where: { isPrimary: true }, take: 1 } } },
          project: { select: { id: true, name: true } },
          // IMP-FIN-04: payments + computed paid/balance for the invoice detail view.
          payments: { orderBy: { paidAt: 'desc' } },
        },
      });
      if (!invoice) return null;
      // DEV-148: the printed invoice names the tenant that issued it, never the
      // platform. Resolve the seller from the invoice's own organization so the
      // header always matches the workspace whose ledger holds the invoice.
      const organization = await ctx.db.organization.findUnique({
        where: { id: invoice.organizationId },
        select: {
          legalName: true,
          displayName: true,
          invoiceAddress: true,
          taxId: true,
          brand: { select: { logoUrl: true, supportEmail: true } },
        },
      });
      if (!organization) return null;
      const issuer = {
        legalName: organization.legalName,
        displayName: organization.displayName,
        logoUrl: organization.brand?.logoUrl ?? null,
        supportEmail: organization.brand?.supportEmail ?? null,
        address: organization.invoiceAddress ?? null,
        taxId: organization.taxId ?? null,
      };
      const amountPaid = round2(invoice.payments.reduce((s, p) => s + Number(p.amount), 0));
      return {
        ...invoice,
        issuer,
        amountPaid,
        balance: round2(Number(invoice.total) - amountPaid),
      };
    }),

  createInvoice: adminProcedure.input(createInvoiceInputSchema).mutation(async ({ ctx, input }) => {
    const orgId = workspaceId(ctx);
    await assertInOrganization(ctx.db.client, orgId, [input.clientId]);
    await assertInOrganization(ctx.db.project, orgId, [input.projectId]);
    // FIN-01: never trust client-sent money. Derive every line `amount`, the
    // `subtotal` and the `total` from quantity × rate (− discount + tax) on the server, so
    // a request claiming subtotal/total = 0 (or a negative) cannot corrupt the
    // stored figure or the paid/outstanding aggregates. Mirrors the AI tool.
    const lineItems = input.items.map((it) => ({
      description: it.description,
      quantity: it.quantity,
      rate: it.rate,
      amount: multiplyMoney(it.quantity, it.rate),
    }));
    const totals = invoiceTotals(
      lineItems.map((it) => it.amount),
      input.tax,
      input.discount
    );
    const totalsError = invoiceTotalsError(totals);
    if (totalsError) throw new TRPCError({ code: 'BAD_REQUEST', message: totalsError });
    const { subtotal, tax, discount, total } = totals;
    assertDerivedInvoiceMoney(lineItems, subtotal, total);

    // INV-<year>-<n>, unique per organization and allocated under a per-tenant
    // lock in the insert's transaction (FIN-09: the sequence resets each year).
    const invoice = await createWithNextInvoiceNumber(ctx.db, (tx, invoiceNumber) =>
      tx.invoice.create({
        data: {
          invoiceNumber,
          clientId: input.clientId,
          projectId: input.projectId || null,
          items: lineItems,
          subtotal,
          tax,
          discount,
          total,
          currency: input.currency,
          status: 'DRAFT',
          dueDate: input.dueDate,
          notes: input.notes,
        },
        include: { client: { select: { name: true } } },
      })
    );

    logActivity(ctx.db, ctx.session.user.id, {
      type: 'invoice_created',
      message: `created invoice ${invoice.invoiceNumber} for ${invoice.client.name} (${moneyLabel(Number(invoice.total), invoice.currency)})`,
      entityType: 'Invoice',
      entityId: invoice.id,
    });

    return invoice;
  }),

  // IMP-FIN-01: full line-item edit of an unsettled invoice. Like createInvoice,
  // every line `amount`, the `subtotal` and the `total` are recomputed SERVER-SIDE
  // from quantity × rate (− discount + tax) — a caller-supplied total is never trusted (FIN-01).
  // Only a DRAFT or SENT invoice may be edited; a PAID/CANCELLED/OVERDUE invoice is
  // settled or void and its figures are frozen.
  updateInvoice: adminProcedure
    .input(
      z.object({
        id: z.string(),
        items: z
          .array(
            z.object({
              description: z.string().min(1),
              quantity: z.number().positive().max(1_000_000),
              rate: positiveMoney(),
            })
          )
          .min(1)
          .max(1_000),
        tax: nonNegativeMoney().optional(),
        discount: nonNegativeMoney().optional(),
        dueDate: z.date().optional(),
        notes: z.string().optional(),
        status: z.enum(['DRAFT', 'SENT']).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Recompute money server-side, identical to createInvoice.
      const lineItems = input.items.map((it) => ({
        description: it.description,
        quantity: it.quantity,
        rate: it.rate,
        amount: multiplyMoney(it.quantity, it.rate),
      }));
      const subtotal = sumMoney(lineItems.map((it) => it.amount));
      assertDerivedInvoiceMoney(lineItems, subtotal, subtotal);

      const invoice = await ctx.db.$transaction(async (tx) => {
        // Serialize edits with payment settlement. Without this lock, a payment can
        // mark the invoice PAID after the status check but before figures are saved.
        await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${input.id} FOR UPDATE`;
        const current = await tx.invoice.findUnique({
          where: { id: input.id },
          select: { status: true, tax: true, discount: true },
        });
        if (!current) throw new TRPCError({ code: 'NOT_FOUND', message: 'Invoice not found' });
        if (current.status !== 'DRAFT' && current.status !== 'SENT') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `A ${current.status.toLowerCase()} invoice can't be edited — only draft or sent invoices.`,
          });
        }

        // Omitted adjustments retain their stored values, read under the settlement lock.
        const totals = invoiceTotals(
          lineItems.map((it) => it.amount),
          input.tax ?? Number(current.tax ?? 0),
          input.discount ?? Number(current.discount ?? 0)
        );
        const totalsError = invoiceTotalsError(totals);
        if (totalsError) throw new TRPCError({ code: 'BAD_REQUEST', message: totalsError });
        const data: Record<string, unknown> = { items: lineItems, ...totals };
        if (input.dueDate) data.dueDate = input.dueDate;
        if (input.notes !== undefined) data.notes = input.notes.trim() || null;
        if (input.status && input.status !== current.status) {
          data.status = input.status;
          // Keep sentAt consistent with the status the same way updateInvoiceStatus does.
          if (input.status === 'SENT') data.sentAt = new Date();
          if (input.status === 'DRAFT') data.sentAt = null;
        }

        return tx.invoice.update({
          where: { id: input.id },
          data,
          include: {
            client: { include: { contacts: { where: { isPrimary: true }, take: 1 } } },
            project: { select: { id: true, name: true } },
            payments: { orderBy: { paidAt: 'desc' } },
          },
        });
      });

      const amountPaid = round2(invoice.payments.reduce((s, p) => s + Number(p.amount), 0));
      return { ...invoice, amountPaid, balance: round2(Number(invoice.total) - amountPaid) };
    }),

  // IMP-FIN-01: email the invoice to the client's primary contact (falling back to
  // any contact that has an email), linking to the print/PDF view. Best-effort send
  // surfaced as a clean error; on success a DRAFT is promoted to SENT + sentAt.
  sendInvoiceEmail: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const invoice = await ctx.db.invoice.findUnique({
        where: { id: input.id },
        include: {
          client: { include: { contacts: { where: { isPrimary: true }, take: 1 } } },
        },
      });
      if (!invoice) throw new TRPCError({ code: 'NOT_FOUND', message: 'Invoice not found' });

      // Prefer the primary contact; otherwise any contact on the client with an email.
      let recipient = invoice.client.contacts[0];
      if (!recipient?.email) {
        const fallback = await ctx.db.clientContact.findFirst({
          where: { clientId: invoice.clientId, email: { not: null } },
        });
        if (fallback) recipient = fallback;
      }
      if (!recipient?.email) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `No contact email on file for ${invoice.client.name}. Add a contact with an email address first.`,
        });
      }

      const mail = templates.invoiceIssued({
        recipientName: recipient.name,
        invoiceNumber: invoice.invoiceNumber,
        clientName: invoice.client.name,
        amountLabel: moneyLabel(Number(invoice.total), invoice.currency),
        dueDate: format(new Date(invoice.dueDate), 'MMM d, yyyy'),
        url: `${appUrl()}/finance/invoices/${invoice.id}/print`,
      });

      try {
        await sendEmail({
          to: { email: recipient.email, name: recipient.name },
          subject: mail.subject,
          html: mail.html,
          text: mail.text,
        });
      } catch (err) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: `Couldn't send the invoice email: ${err instanceof Error ? err.message : 'unknown error'}`,
        });
      }

      // Promote DRAFT → SENT only after a successful send.
      const wasDraft = invoice.status === 'DRAFT';
      if (wasDraft) {
        await ctx.db.invoice.update({
          where: { id: invoice.id },
          data: { status: 'SENT', sentAt: new Date() },
        });
      }

      logActivity(ctx.db, ctx.session.user.id, {
        type: 'invoice_sent',
        message: `emailed invoice ${invoice.invoiceNumber} to ${recipient.email} (${invoice.client.name})`,
        entityType: 'Invoice',
        entityId: invoice.id,
      });

      return {
        sentTo: recipient.email,
        status: wasDraft ? ('SENT' as const) : invoice.status,
      };
    }),

  updateInvoiceStatus: adminProcedure
    .input(
      z.object({
        id: z.string(),
        status: z.enum(['DRAFT', 'SENT', 'PAID', 'OVERDUE', 'CANCELLED']),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // FIN-06: enforce a status state-machine, never re-fire side-effects on a
      // no-op, and reset payment/issue timestamps only when the transition requires it.
      const current = await ctx.db.invoice.findUnique({
        where: { id: input.id },
        select: { status: true },
      });
      if (!current) throw new TRPCError({ code: 'NOT_FOUND', message: 'Invoice not found' });

      const prior = current.status;
      const next = input.status;

      const transitionError = invoiceStatusTransitionError(prior, next);
      if (transitionError) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: transitionError,
        });
      }

      // No-op: don't overwrite paidAt/sentAt or re-emit activity/notifications.
      if (prior === next) {
        return ctx.db.invoice.findUniqueOrThrow({
          where: { id: input.id },
          include: { client: { select: { name: true } } },
        });
      }

      const changed = await ctx.db.invoice.updateMany({
        where: { id: input.id, status: prior },
        data: invoiceStatusUpdate(prior, next, new Date()),
      });
      if (changed.count !== 1) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Invoice status changed concurrently. Refresh and try again.',
        });
      }
      const invoice = await ctx.db.invoice.findUniqueOrThrow({
        where: { id: input.id },
        include: { client: { select: { name: true } } },
      });

      if (next === 'SENT') {
        logActivity(ctx.db, ctx.session.user.id, {
          type: 'invoice_sent',
          message: `sent invoice ${invoice.invoiceNumber} to ${invoice.client.name} ($${Number(invoice.total).toLocaleString()})`,
          entityType: 'Invoice',
          entityId: invoice.id,
        });
      }

      return invoice;
    }),

  // IMP-FIN-04: record a (partial) payment against an invoice. The payment's
  // currency is inherited from the invoice (never caller-supplied). We re-sum every
  // payment for the invoice inside the transaction and flip it to PAID the moment
  // the balance is covered; a payment that doesn't cover the total leaves the status
  // untouched (still SENT/OVERDUE). Overpayment beyond a half-cent is rejected.
  addPayment: adminProcedure
    .input(
      z.object({
        invoiceId: z.string(),
        amount: storedMoney(),
        method: z.string().max(100).optional(),
        note: z.string().max(1000).optional(),
        paidAt: z.date().optional(),
        // N9.1: generated once per payment attempt by the client and resent on retry,
        // so a lost response or double submit records the payment once.
        idempotencyKey: z.string().uuid(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const amount = round2(input.amount);

      // IMP-REST-03: return the event from the tx, fire it only AFTER commit.
      const { result, paidEvent } = await ctx.db.$transaction(async (tx) => {
        // Use the same invoice-row lock as updateInvoice so settlement and edits
        // cannot both proceed from stale status/total snapshots.
        await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${input.invoiceId} FOR UPDATE`;
        const invoice = await tx.invoice.findUnique({
          where: { id: input.invoiceId },
          select: {
            id: true,
            invoiceNumber: true,
            status: true,
            total: true,
            currency: true,
            clientId: true,
            projectId: true,
          },
        });
        if (!invoice) throw new TRPCError({ code: 'NOT_FOUND', message: 'Invoice not found' });

        // A retry of a payment already recorded replays it. Checked before the status
        // guards so retrying the payment that settled the invoice is not refused.
        // Same-invoice retries serialize on the row lock above; a key reused on
        // another invoice meets the unique index and is refused below.
        const replay = await tx.payment.findFirst({
          where: { idempotencyKey: input.idempotencyKey },
        });
        if (replay) {
          if (replay.invoiceId !== invoice.id || round2(Number(replay.amount)) !== amount) {
            throw idempotencyConflict();
          }
          const paid = await tx.payment.aggregate({
            where: { invoiceId: invoice.id },
            _sum: { amount: true },
          });
          const replayTotal = round2(Number(invoice.total));
          const replayPaid = round2(Number(paid._sum.amount ?? 0));
          return {
            result: {
              payment: replay,
              amountPaid: replayPaid,
              balance: round2(replayTotal - replayPaid),
              status: invoice.status,
            },
            paidEvent: null,
          };
        }

        // A DRAFT isn't owed yet, and a PAID/CANCELLED invoice shouldn't accrue more
        // payments — reject each as a clean validation error rather than a DB write.
        if (invoice.status === 'DRAFT') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Send the invoice before recording a payment.',
          });
        }
        if (invoice.status === 'PAID') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'This invoice is already paid in full.',
          });
        }
        if (invoice.status === 'CANCELLED') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Cannot record a payment against a cancelled invoice.',
          });
        }

        const total = round2(Number(invoice.total));
        const prior = await tx.payment.aggregate({
          where: { invoiceId: invoice.id },
          _sum: { amount: true },
        });
        const alreadyPaid = round2(Number(prior._sum.amount ?? 0));
        const newPaid = sumMoney([alreadyPaid, amount]);

        // Reject overpayment beyond a half-cent rounding tolerance.
        if (newPaid > total + PAYMENT_EPSILON) {
          const balance = round2(total - alreadyPaid);
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Payment exceeds the outstanding balance of ${balance.toFixed(2)}.`,
          });
        }

        const payment = await tx.payment
          .create({
            data: {
              invoiceId: invoice.id,
              amount,
              currency: invoice.currency,
              method: input.method?.trim() || null,
              note: input.note?.trim() || null,
              idempotencyKey: input.idempotencyKey,
              ...(input.paidAt && { paidAt: input.paidAt }),
            },
          })
          .catch((error: unknown) => {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
              throw idempotencyConflict();
            }
            throw error;
          });

        // DEV-166: money received is revenue. Finance KPIs, P&L and the dashboard
        // read income from the transactions ledger, so post the payment there in
        // the same transaction. The FK cascades, so deleting the payment removes it.
        await tx.transaction.create({
          data: {
            type: 'INCOME',
            amount,
            currency: invoice.currency,
            description: `Payment for ${invoice.invoiceNumber}`,
            clientId: invoice.clientId,
            projectId: invoice.projectId ?? null,
            paymentId: payment.id,
            date: payment.paidAt ?? input.paidAt ?? new Date(),
          },
        });

        // Balance covered → mark PAID (the DRAFT/PAID guards above mean we only ever
        // flip from SENT/OVERDUE here). Otherwise leave the status as-is.
        const fullyPaid = newPaid >= total - PAYMENT_EPSILON;
        if (fullyPaid) {
          await tx.invoice.update({
            where: { id: invoice.id },
            data: { status: 'PAID', paidAt: new Date() },
          });
        }

        return {
          result: {
            payment,
            amountPaid: newPaid,
            balance: round2(total - newPaid),
            status: fullyPaid ? ('PAID' as const) : invoice.status,
          },
          paidEvent: fullyPaid
            ? {
                invoiceId: invoice.id,
                invoiceNumber: invoice.invoiceNumber,
                total,
                currency: invoice.currency,
                clientId: invoice.clientId,
              }
            : null,
        };
      });

      // IMP-REST-03: fan out invoice.paid once the invoice has truly flipped to
      // PAID and the transaction has committed. Fire-and-forget — emitEvent
      // never throws, so it can't affect the recorded payment.
      if (paidEvent) {
        const { invoiceNumber, ...webhookEvent } = paidEvent;
        logActivity(ctx.db, ctx.session.user.id, {
          type: 'invoice_paid',
          message: `marked invoice ${invoiceNumber} as paid (${paidEvent.currency} ${paidEvent.total.toFixed(2)})`,
          entityType: 'Invoice',
          entityId: paidEvent.invoiceId,
        });
        emitEvent(ctx.db, ctx.entitlements, 'invoice.paid', webhookEvent);
      }

      return result;
    }),

  // IMP-FIN-04: remove a payment and recompute. If deleting it drops a PAID invoice
  // back below its total, revert the invoice to SENT and clear paidAt so it re-enters
  // the outstanding pipeline.
  deletePayment: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      return ctx.db.$transaction(async (tx) => {
        const payment = await tx.payment.findUnique({
          where: { id: input.id },
          select: { id: true, invoiceId: true },
        });
        if (!payment) throw new TRPCError({ code: 'NOT_FOUND', message: 'Payment not found' });

        // Join updateInvoice and addPayment's invoice-row serialization protocol
        // before changing either the payment set or the derived invoice status.
        await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${payment.invoiceId} FOR UPDATE`;

        await tx.payment.delete({ where: { id: payment.id } });

        const invoice = await tx.invoice.findUnique({
          where: { id: payment.invoiceId },
          select: { id: true, status: true, total: true },
        });
        if (!invoice) return { invoiceId: payment.invoiceId, amountPaid: 0, balance: 0 };

        const total = round2(Number(invoice.total));
        const agg = await tx.payment.aggregate({
          where: { invoiceId: invoice.id },
          _sum: { amount: true },
        });
        const amountPaid = round2(Number(agg._sum.amount ?? 0));

        if (invoice.status === 'PAID' && amountPaid < total - PAYMENT_EPSILON) {
          await tx.invoice.update({
            where: { id: invoice.id },
            data: { status: 'SENT', paidAt: null },
          });
        }

        return { invoiceId: invoice.id, amountPaid, balance: round2(total - amountPaid) };
      });
    }),

  // IMP-FIN-04: flip every SENT invoice whose due date has passed to OVERDUE. This is
  // the action a nightly cron would call; exposed here for an operator button. Returns
  // how many invoices were flagged.
  markOverdueInvoices: adminProcedure.mutation(async ({ ctx }) => {
    const result = await ctx.db.invoice.updateMany({
      where: { status: 'SENT', dueDate: { lt: new Date() } },
      data: invoiceStatusUpdate('SENT', 'OVERDUE', new Date()),
    });
    return { count: result.count };
  }),

  getRecurringExpenses: adminProcedure.query(async ({ ctx }) => {
    const expenses = await ctx.db.recurringExpense.findMany({
      where: { active: true },
    });

    const zone = ctx.organization?.timezone;
    const day = workspaceToday(zone);
    const today = workspaceDateRange(day, day, zone).from;

    // Surface the next upcoming due date (rolled past any lapsed cycles), then sort
    // by it so the soonest-due subscription leads the list.
    return expenses
      .map((exp) => ({
        ...exp,
        intervalLabel: recurringIntervalLabel(exp.interval),
        nextDueDate: rollForwardDueDate(exp.nextDueDate, exp.interval, today, zone, exp.billingDay),
      }))
      .sort((a, b) => a.nextDueDate.getTime() - b.nextDueDate.getTime());
  }),

  createRecurringExpense: adminProcedure
    .input(
      z.object({
        name: z.string().min(1),
        amount: storedMoney(),
        currency: z.enum(['USD', 'PKR']).default('USD'),
        category: z.enum([
          'SALARIES',
          'SUBSCRIPTIONS',
          'OFFICE',
          'MARKETING',
          'HOSTING',
          'SOFTWARE',
          'HARDWARE',
          'TRAVEL',
          'UTILITIES',
          'MISCELLANEOUS',
        ]),
        interval: z.string().toLowerCase().pipe(recurringInterval),
        nextDueDate: z.date(),
        vendorName: z.string().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      return ctx.db.recurringExpense.create({
        data: {
          ...input,
          billingDay: recurringBillingDay(input.nextDueDate, ctx.organization?.timezone),
        },
      });
    }),

  deleteRecurringExpense: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      return ctx.db.recurringExpense.update({
        where: { id: input.id },
        data: { active: false },
      });
    }),

  postDueRecurringExpenses: adminProcedure.mutation(({ ctx }) =>
    ctx.db.$transaction((tx) =>
      postDueRecurringExpenses(tx, workspaceId(ctx), ctx.organization?.timezone, new Date())
    )
  ),

  // IMP-FIN-03: spend-against-budget rollup. For each project carrying a budget,
  // total its posted EXPENSE transactions per currency. A budget is a single
  // Decimal with no currency, so each currency's spend is compared with it on its
  // own; different currencies are never added together (N9.4). A cross-currency
  // total and percentage exist only when the project spent in one currency.
  getBudgetVsActuals: adminProcedure.query(async ({ ctx }) => {
    const projects = await ctx.db.project.findMany({
      where: { budget: { not: null } },
      select: { id: true, name: true, budget: true },
    });
    if (projects.length === 0) return [];

    const grouped = await ctx.db.transaction.groupBy({
      by: ['projectId', 'currency'],
      _sum: { amount: true },
      where: { type: 'EXPENSE', projectId: { in: projects.map((p) => p.id) } },
    });

    return projects.map((p) => {
      const budget = round2(Number(p.budget));
      const percent = (amount: number) => (budget > 0 ? Math.round((amount / budget) * 100) : 0);
      const spent = grouped
        .filter((g) => g.projectId === p.id)
        .map((g) => {
          const amount = round2(Number(g._sum.amount ?? 0));
          return {
            currency: g.currency,
            amount,
            pct: percent(amount),
            overBudget: amount > budget,
          };
        })
        .sort((a, b) => a.currency.localeCompare(b.currency));
      const single = spent.length <= 1 ? (spent[0]?.amount ?? 0) : null;
      return {
        projectId: p.id,
        name: p.name,
        budget,
        spent,
        totalSpent: single,
        pct: single === null ? null : percent(single),
        overBudget: spent.some((s) => s.overBudget),
      };
    });
  }),

  getFinancialSummary: adminProcedure.query(async ({ ctx }) => {
    const now = new Date();
    const zone = workspaceTimezone(ctx.organization?.timezone);
    const startOfMonth = workspaceMonthRange(zone, now).from;
    const january = workspaceToday(zone, now).slice(0, 4) + '-01-01';
    const startOfYear = workspaceDateRange(january, january, zone).from;

    // FIN-02: group every aggregate BY currency. Summing USD + PKR into one
    // scalar misstates totals (a hardcoded "$" on Rs hundreds of thousands), so
    // each figure is returned as a per-currency breakdown the UI renders apart.
    const txGroup = (where: Record<string, unknown>) =>
      ctx.db.transaction.groupBy({ by: ['currency'], _sum: { amount: true }, where });
    const postedGroup = (date: { gte: Date; lte: Date }) =>
      ctx.db.transaction.groupBy({
        by: ['recurringExpenseId'],
        _sum: { amount: true },
        where: { type: 'EXPENSE', recurringExpenseId: { not: null }, date },
      });

    const [
      monthlyIncomeG,
      monthlyExpenseG,
      yearlyIncomeG,
      yearlyExpenseG,
      paidInvoicesG,
      outstandingInvoicesG,
      recurring,
      postedMonthG,
      postedYearG,
    ] = await Promise.all([
      // FIN-04: cap each "this period" window at `now` so future-dated rows can't
      // inflate it (the bounded P&L would otherwise disagree with these KPIs).
      txGroup({ type: 'INCOME', date: { gte: startOfMonth, lte: now } }),
      txGroup({ type: 'EXPENSE', date: { gte: startOfMonth, lte: now } }),
      txGroup({ type: 'INCOME', date: { gte: startOfYear, lte: now } }),
      txGroup({ type: 'EXPENSE', date: { gte: startOfYear, lte: now } }),
      ctx.db.invoice.groupBy({
        by: ['currency'],
        _sum: { total: true },
        _count: true,
        where: { status: 'PAID' },
      }),
      // Keep this aggregation in Postgres. Loading every open invoice and all
      // of its payments makes this dashboard query grow with the tenant's full
      // receivables history. Both tables remain protected by request-scoped RLS.
      getOutstandingInvoiceGroups(ctx.db),
      ctx.db.recurringExpense.findMany({
        where: { active: true },
        select: {
          id: true,
          name: true,
          amount: true,
          currency: true,
          interval: true,
        },
      }),
      // Posted recurring cycles still in each window, per expense (N9.3).
      postedGroup({ gte: startOfMonth, lte: now }),
      postedGroup({ gte: startOfYear, lte: now }),
    ]);

    const monthlyIncome = fromCurrencyGroups(monthlyIncomeG, 'amount');
    const yearlyIncome = fromCurrencyGroups(yearlyIncomeG, 'amount');

    // FIN-05: fold each active subscription's monthly-equivalent run-rate
    // (currency-aware) into the monthly/yearly expense. A posted cycle is already
    // an EXPENSE transaction in the groups above, so the amount of that expense's
    // postings still in the ledger for the period comes off its run-rate instead
    // of being counted twice (N9.3). An edited or deleted posting takes off only
    // what remains. The run-rate never goes below zero.
    const postedIn = (
      groups: Array<{ recurringExpenseId: string | null; _sum: { amount: unknown } }>
    ) => new Map(groups.map((g) => [g.recurringExpenseId, Number(g._sum.amount ?? 0)]));
    const postedThisMonth = postedIn(postedMonthG ?? []);
    const postedThisYear = postedIn(postedYearG ?? []);
    const recurringMonthlyMap = new Map<string, number>();
    const recurringYearlyMap = new Map<string, number>();
    const add = (map: Map<string, number>, currency: string, amount: number) =>
      map.set(currency, (map.get(currency) ?? 0) + amount);
    const unsupported: Array<{ id: string; name: string; interval: string }> = [];
    for (const e of recurring) {
      const interval = recurringInterval.safeParse(e.interval.toLowerCase());
      if (!interval.success) {
        unsupported.push({ id: e.id, name: e.name, interval: e.interval });
        continue;
      }
      const factor = RECURRING_MONTHLY_FACTOR[interval.data]!;
      const amount = Number(e.amount);
      add(
        recurringMonthlyMap,
        e.currency,
        Math.max(0, amount * factor - (postedThisMonth.get(e.id) ?? 0))
      );
      add(
        recurringYearlyMap,
        e.currency,
        Math.max(0, amount * factor * 12 - (postedThisYear.get(e.id) ?? 0))
      );
    }
    const cents = (map: Map<string, number>): CurrencyAmount[] =>
      Array.from(map, ([currency, amount]) => ({ currency, amount: roundMoney(amount) }));
    const recurringMonthly = cents(recurringMonthlyMap);
    const recurringYearly = cents(recurringYearlyMap);

    const monthlyExpense = sumByCurrency(
      fromCurrencyGroups(monthlyExpenseG, 'amount'),
      recurringMonthly
    );
    const yearlyExpense = sumByCurrency(
      fromCurrencyGroups(yearlyExpenseG, 'amount'),
      recurringYearly
    );

    // Postgres subtracts all partial payments per invoice and clamps anomalous
    // legacy overpayments before summing, so one overpayment cannot hide another
    // invoice's positive balance.
    const totalOutstanding = sumByCurrency(
      outstandingInvoicesG.map(({ currency, amount }) => ({
        currency,
        amount: Number(amount ?? 0),
      }))
    );

    return {
      unsupported,
      monthlyIncome,
      monthlyExpense,
      monthlyProfit: diffByCurrency(monthlyIncome, monthlyExpense),
      yearlyIncome,
      yearlyExpense,
      yearlyProfit: diffByCurrency(yearlyIncome, yearlyExpense),
      totalPaid: fromCurrencyGroups(paidInvoicesG, 'total'),
      paidCount: paidInvoicesG.reduce((s, g) => s + g._count, 0),
      totalOutstanding,
      outstandingCount: outstandingInvoicesG.reduce((sum, group) => sum + Number(group.count), 0),
    };
  }),

  getPnlReport: adminProcedure
    .input(
      z.object({
        period: z.enum(['monthly', 'quarterly', 'yearly']).default('monthly'),
        months: z.number().min(1).max(24).default(12),
      })
    )
    .query(async ({ ctx, input }) => {
      const now = new Date();

      // FIN-02: P&L is reported PER currency — income/expense are grouped by
      // currency per month (and the category breakdown by category+currency), so
      // the trend chart and pie never blend USD and PKR. The client picks one
      // currency to view at a time.
      const zone = workspaceTimezone(ctx.organization?.timezone);
      const january = workspaceToday(zone, now).slice(0, 4) + '-01-01';
      const monthRanges: Date[] = [];
      const groupPromises = [];
      for (let i = input.months - 1; i >= 0; i--) {
        const { from: date, to } = workspaceMonthRange(zone, now, -i);
        monthRanges.push(date);
        groupPromises.push(
          ctx.db.transaction.groupBy({
            by: ['currency'],
            _sum: { amount: true },
            where: { type: 'INCOME', date: { gte: date, lt: to } },
          }),
          ctx.db.transaction.groupBy({
            by: ['currency'],
            _sum: { amount: true },
            where: { type: 'EXPENSE', date: { gte: date, lt: to } },
          })
        );
      }

      const monthGroups = await Promise.all(groupPromises);

      // Expense breakdown by category AND currency (year-to-date).
      const categoryGroups = await ctx.db.transaction.groupBy({
        by: ['category', 'currency'],
        _sum: { amount: true },
        where: { type: 'EXPENSE', date: { gte: workspaceDateRange(january, january, zone).from } },
        orderBy: { _sum: { amount: 'desc' } },
      });

      // Per-month per-currency amount lookup helper.
      const amountFor = (
        groups: Array<{ currency: string; _sum: { amount: unknown } }>,
        currency: string
      ) => Number(groups.find((g) => g.currency === currency)?._sum.amount ?? 0);

      const monthIncome = monthRanges.map((_, idx) =>
        fromCurrencyGroups(monthGroups[idx * 2], 'amount')
      );
      const monthExpense = monthRanges.map((_, idx) =>
        fromCurrencyGroups(monthGroups[idx * 2 + 1], 'amount')
      );
      const currencies = currenciesPresent(
        ...monthIncome,
        ...monthExpense,
        fromCurrencyGroups(categoryGroups, 'amount')
      );

      const byCurrency: Record<
        string,
        {
          data: Array<{
            period: string;
            income: number;
            expense: number;
            profit: number;
            margin: number;
          }>;
          categoryBreakdown: Array<{ category: string; amount: number }>;
        }
      > = {};

      for (const currency of currencies) {
        const data = monthRanges.map((date, idx) => {
          const incomeAmt = amountFor(monthGroups[idx * 2], currency);
          const expenseAmt = amountFor(monthGroups[idx * 2 + 1], currency);
          return {
            period: date.toLocaleDateString('en-US', {
              month: 'short',
              year: 'numeric',
              timeZone: zone,
            }),
            income: incomeAmt,
            expense: expenseAmt,
            // FIN-08: round to cents / 2-dp so raw JSON doesn't leak float artifacts
            // (e.g. 0.20000000000000018) from Decimal→Number subtraction.
            profit: round2(incomeAmt - expenseAmt),
            margin:
              incomeAmt > 0 ? Math.round(((incomeAmt - expenseAmt) / incomeAmt) * 10000) / 100 : 0,
          };
        });
        const categoryBreakdown = categoryGroups
          .filter((c) => c.currency === currency)
          .map((c) => ({
            category: c.category || 'Uncategorized',
            amount: Number(c._sum.amount || 0),
          }))
          .filter((c) => c.amount !== 0)
          .sort((a, b) => b.amount - a.amount);
        byCurrency[currency] = { data, categoryBreakdown };
      }

      return { currencies, byCurrency };
    }),
});
