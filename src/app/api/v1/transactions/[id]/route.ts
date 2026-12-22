import { NextResponse } from 'next/server';
import { z } from 'zod';
import { financeApiLinks, validateFinanceApiLinks } from '@/lib/finance/api-links';
import { withApiAuth } from '@/lib/api-auth';
import { readJson } from '@/lib/api-json';
import { paymentLedgerDeleteError, paymentLedgerUpdateError } from '@/lib/finance/payment-ledger';

const updateSchema = z.object({
  type: z.enum(['INCOME', 'EXPENSE']).optional(),
  amount: z.number().positive().optional(),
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
  projectId: z.string().trim().min(1).nullable().optional(),
  clientId: z.string().trim().min(1).nullable().optional(),
  date: z.string().datetime().optional(),
});

export const PATCH = withApiAuth(
  'finance:write',
  async (authCtx, request, ctx: { params: Promise<{ id: string }> }) => {
    const { id } = await ctx.params;
    const __j = await readJson(request); // REST-05
    if (!__j.ok) return __j.response;
    const body = __j.data;
    const parsed = updateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.issues },
        { status: 400 }
      );
    }
    const existing = await authCtx.db.transaction.findUnique({
      where: { id },
      select: { id: true, paymentId: true, type: true, amount: true, date: true },
    });
    if (!existing) return NextResponse.json({ error: 'Transaction not found' }, { status: 404 });

    const { date, ...data } = parsed.data;

    // DEV-166: a payment-posted INCOME row only changes through its payment.
    const lockedError = paymentLedgerUpdateError(existing, {
      type: data.type,
      amount: data.amount,
      date: date ? new Date(date) : undefined,
    });
    if (lockedError) return NextResponse.json({ error: lockedError }, { status: 409 });

    const refusal = await validateFinanceApiLinks(authCtx, data);
    if (refusal) return refusal;

    const transaction = await authCtx.db.transaction.update({
      omit: financeApiLinks(authCtx).omit,
      where: { id },
      data: { ...data, ...(date && { date: new Date(date) }) },
    });
    return NextResponse.json({ data: transaction });
  }
);

export const DELETE = withApiAuth(
  'finance:write',
  async (authCtx, _request, ctx: { params: Promise<{ id: string }> }) => {
    const { id } = await ctx.params;
    const existing = await authCtx.db.transaction.findUnique({
      where: { id },
      select: { id: true, paymentId: true },
    });
    if (!existing) return NextResponse.json({ error: 'Transaction not found' }, { status: 404 });
    const lockedError = paymentLedgerDeleteError(existing);
    if (lockedError) return NextResponse.json({ error: lockedError }, { status: 409 });
    await authCtx.db.transaction.delete({ where: { id } });
    return NextResponse.json({ success: true });
  }
);
