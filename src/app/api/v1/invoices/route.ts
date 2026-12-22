import { NextResponse } from 'next/server';
import { z } from 'zod';
import { withApiAuth } from '@/lib/api-auth';
import { logActivity } from '@/server/activity';
import { readJson } from '@/lib/api-json';
import { createWithNextInvoiceNumber } from '@/lib/finance/invoice-number';
import {
  invoiceBillingError,
  invoiceBillingFields,
  validInvoiceBilling,
} from '@/lib/finance/invoice-billing';
import { financeApiLinks, validateFinanceApiLinks } from '@/lib/finance/api-links';
import { invoiceRecipientName, invoiceTotalLabel } from '@/lib/finance/invoice-display';
import { invoiceTotals, invoiceTotalsError } from '@/lib/finance/invoice-totals';
import { isPersistableMoney, MAX_MONEY, multiplyMoney } from '@/lib/finance/money';

export const GET = withApiAuth('finance:read', async (ctx, request) => {
  const url = new URL(request.url);
  const status = url.searchParams.get('status');
  const clientId = url.searchParams.get('clientId');
  const cursor = url.searchParams.get('cursor');
  const limitParam = url.searchParams.get('limit');
  const limit = limitParam ? Math.min(Math.max(parseInt(limitParam, 10) || 1, 1), 1000) : undefined;

  const links = financeApiLinks(ctx);
  if (clientId && links.omit.clientId) {
    return NextResponse.json({ error: 'Clients access is required.' }, { status: 403 });
  }
  const where: Record<string, unknown> = {};
  if (status) where.status = status;
  if (clientId) where.clientId = clientId;

  const invoices = await ctx.db.invoice.findMany({
    where,
    take: limit,
    ...(cursor && { cursor: { id: cursor }, skip: 1 }),
    ...links,
    orderBy: { createdAt: 'desc' },
  });
  return NextResponse.json({ data: invoices });
});

// Money columns are Decimal(12,2): Postgres caps a value at 9,999,999,999.99.
// Bound + non-negative so an oversized/negative input is a clean 400, not a raw
// DB 500 (FIN-07) and not a paid/outstanding-corrupting negative (FIN-01).
const lineItemSchema = z.object({
  description: z.string().min(1),
  quantity: z.number().positive().max(1_000_000),
  rate: z.number().nonnegative().max(MAX_MONEY),
  // amount is accepted for backward-compat but ignored — the server recomputes
  // it from quantity × rate so a forged amount cannot skew the total.
  amount: z.number().optional(),
});

const createInvoiceSchema = invoiceBillingFields
  .extend({
    projectId: z.string().trim().min(1).optional(),
    items: z.array(lineItemSchema).min(1).max(1_000),
    // subtotal/total are intentionally NOT accepted — they are derived server-side.
    discount: z.number().nonnegative().max(MAX_MONEY).default(0),
    tax: z.number().nonnegative().max(MAX_MONEY).default(0),
    currency: z.enum(['USD', 'PKR']).default('USD'),
    dueDate: z.string().datetime(),
    notes: z.string().optional(),
  })
  .refine(validInvoiceBilling, invoiceBillingError);

export const POST = withApiAuth('finance:write', async (ctx, request) => {
  const json = await readJson(request); // REST-05: malformed JSON → 400, not 500
  if (!json.ok) return json.response;
  const parsed = createInvoiceSchema.safeParse(json.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid input', details: parsed.error.issues },
      { status: 400 }
    );
  }

  // FIN-01: derive line amounts, subtotal and total on the server from
  // quantity × rate (− discount + tax). Client-sent subtotal/total are never used.
  const items = parsed.data.items.map((it) => ({
    description: it.description,
    quantity: it.quantity,
    rate: it.rate,
    amount: multiplyMoney(it.quantity, it.rate),
  }));
  const totals = invoiceTotals(
    items.map((it) => it.amount),
    parsed.data.tax,
    parsed.data.discount
  );
  const totalsError = invoiceTotalsError(totals);
  if (totalsError || items.some((item) => !isPersistableMoney(item.amount))) {
    const detail =
      totalsError && totals.discount > totals.subtotal
        ? { path: ['discount'], message: totalsError }
        : { message: 'Derived invoice amount exceeds the allowed range' };
    return NextResponse.json({ error: 'Invalid input', details: [detail] }, { status: 400 });
  }

  const { clientId, projectId, billingName, billingEmail } = parsed.data;
  const refusal = await validateFinanceApiLinks(ctx, parsed.data);
  if (refusal) return refusal;

  // Same per-organization, per-year INV sequence as finance.createInvoice.
  const invoice = await createWithNextInvoiceNumber(ctx.db, (tx, invoiceNumber) =>
    tx.invoice.create({
      data: {
        invoiceNumber,
        clientId: clientId ?? null,
        billingName,
        billingEmail,
        projectId: projectId || null,
        items,
        ...totals,
        currency: parsed.data.currency,
        status: 'DRAFT',
        dueDate: new Date(parsed.data.dueDate),
        notes: parsed.data.notes,
      },
      include: { client: clientId ? { select: { name: true } } : undefined },
    })
  );

  logActivity(ctx.db, ctx.userId, {
    type: 'invoice_created',
    message: `created invoice ${invoice.invoiceNumber} for ${invoiceRecipientName(invoice)} (${invoiceTotalLabel(invoice)})`,
    entityType: 'Invoice',
    entityId: invoice.id,
  });

  return NextResponse.json({ data: invoice }, { status: 201 });
});
