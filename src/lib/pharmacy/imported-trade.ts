import 'server-only';
import { TRPCError } from '@trpc/server';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { dashboardDay } from './dashboard-period';

const amount = z.number().int().nonnegative().safe();
export const importedTradeSchema = z
  .object({
    version: z.literal(1),
    organizationId: z.string().min(1),
    branchId: z.string().min(1),
    lastImportedDay: dashboardDay,
    days: z.array(
      z
        .object({
          date: dashboardDay,
          salesMinor: amount,
          refundsMinor: amount,
        })
        .strict()
    ),
  })
  .strict()
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    for (const day of file.days) {
      if (day.date > file.lastImportedDay || seen.has(day.date))
        ctx.addIssue({
          code: 'custom',
          message: 'Imported dates must be unique and at or before cutover.',
        });
      seen.add(day.date);
    }
  });
export type ImportedTrade = z.infer<typeof importedTradeSchema>;

/** Read only after dashboard and financial authorization; never expose the path or source errors. */
export async function readImportedTrade(
  organizationId: string,
  branchIds: string[]
): Promise<ImportedTrade | null> {
  const path = process.env.PHARMACY_IMPORTED_TRADE_FILE;
  if (!path) return null;
  // Independent binding prevents a misplaced file from choosing its own tenant.
  if (
    process.env.PHARMACY_IMPORTED_TRADE_ORGANIZATION_ID !== organizationId ||
    !branchIds.includes(process.env.PHARMACY_IMPORTED_TRADE_BRANCH_ID ?? '')
  )
    return null;
  try {
    const file = importedTradeSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    if (
      file.organizationId !== organizationId ||
      file.branchId !== process.env.PHARMACY_IMPORTED_TRADE_BRANCH_ID
    )
      throw new Error('Scope mismatch');
    return file;
  } catch {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'Imported sales history could not be loaded. Ask an administrator to check the import file.',
    });
  }
}
