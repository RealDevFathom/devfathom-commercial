import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { PHARMACY_REPORT_EXPORTS } from '@/lib/pharmacy/report-csv';
import { pharmacyReportsRouter } from '@/server/routers/pharmacy-reports';
import { createTRPCContext } from '@/server/trpc';

const filterId = z.string().trim().min(1).max(128).optional();
const query = z
  .object({
    report: z.enum(PHARMACY_REPORT_EXPORTS),
    branch: filterId,
    supplier: filterId,
    ingredient: filterId,
    batch: filterId,
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })
  .strict();

const STATUS: Record<string, number> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
};

/** Downloads a pharmacy Reports table as CSV. Authorization lives in the procedure. */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const parsed = query.safeParse(Object.fromEntries(params));
  const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
  if (!parsed.success || params.size !== new Set(params.keys()).size) {
    return new Response('Invalid pharmacy report export filters.', { status: 400, headers });
  }
  try {
    const ctx = await createTRPCContext({ req: request });
    const file = await pharmacyReportsRouter.createCaller(ctx).exportCsv({
      report: parsed.data.report,
      ...(parsed.data.branch ? { branchId: parsed.data.branch } : {}),
      ...(parsed.data.supplier ? { supplierId: parsed.data.supplier } : {}),
      ...(parsed.data.ingredient ? { ingredientId: parsed.data.ingredient } : {}),
      ...(parsed.data.batch ? { batchId: parsed.data.batch } : {}),
      from: parsed.data.from,
      to: parsed.data.to,
    });
    return new Response(file.content, {
      headers: {
        ...headers,
        'Content-Disposition': `attachment; filename="${file.filename}"`,
        'Content-Type': file.contentType,
      },
    });
  } catch (error) {
    if (error instanceof TRPCError && STATUS[error.code])
      return new Response(error.message, { status: STATUS[error.code], headers });
    // createCaller wraps unexpected failures as INTERNAL_SERVER_ERROR; never echo their message.
    console.error('Pharmacy report export failed', error);
    return new Response('Pharmacy report export failed.', {
      status: 500,
      headers,
    });
  }
}
