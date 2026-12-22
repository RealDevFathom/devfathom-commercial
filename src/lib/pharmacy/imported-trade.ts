import 'server-only';
import { TRPCError } from '@trpc/server';
import { open, type FileHandle } from 'node:fs/promises';
import { z } from 'zod';
import { dashboardDay, dashboardRangeTooLong } from './dashboard-period';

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

type Binding = { path: string; organizationId: string; branchId: string };

function configuredTrade(organizationId: string): Binding | null {
  const path = process.env.PHARMACY_IMPORTED_TRADE_FILE;
  const branchId = process.env.PHARMACY_IMPORTED_TRADE_BRANCH_ID;
  // Independent binding prevents a misplaced file from choosing its own tenant.
  if (
    !path ||
    !organizationId ||
    !branchId ||
    process.env.PHARMACY_IMPORTED_TRADE_ORGANIZATION_ID !== organizationId
  )
    return null;
  return { path, organizationId, branchId };
}

/** Select the archive's clock only from branches already authorized for this report. */
export function importedTradeBranch<T extends { id: string }>(
  organizationId: string,
  branches: readonly T[]
) {
  const binding = configuredTrade(organizationId);
  if (!binding) return undefined;
  return branches.find((branch) => branch.id === binding.branchId);
}

function validateTrade(content: string, binding: Binding) {
  const file = importedTradeSchema.parse(JSON.parse(content));
  if (file.organizationId !== binding.organizationId || file.branchId !== binding.branchId)
    throw new Error('Scope mismatch');
  return file;
}

function unavailable() {
  return new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Imported sales history could not be loaded. Ask an administrator to check the import file.',
  });
}

type TradeWindow = { first: string; last: string };

/** Read only after dashboard and financial authorization; never expose the path or source errors. */
export async function readImportedTrade(
  organizationId: string,
  branchIds: string[],
  window?: TradeWindow
): Promise<ImportedTrade | null> {
  const binding = configuredTrade(organizationId);
  if (!binding || !branchIds.includes(binding.branchId)) return null;
  return (await readSelection(binding, window)).trade;
}

async function fingerprint(handle: FileHandle) {
  const { dev, ino, size, mtimeNs, ctimeNs } = await handle.stat({ bigint: true });
  return [dev, ino, size, mtimeNs, ctimeNs].join(':');
}

async function buildIndex(handle: FileHandle, binding: Binding, version: string) {
  const file = validateTrade(await handle.readFile('utf8'), binding);
  file.days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if ((await fingerprint(handle)) !== version) throw new Error('Archive changed during read');
  return file;
}

// One generation per worker. Concurrent readers share validation only after opening
// the file themselves and matching its scope and identity on their own descriptor.
let index: { key: string; ready: Promise<ImportedTrade> } | undefined;

async function reportIndex(binding: Binding) {
  const handle = await open(binding.path, 'r');
  try {
    const version = await fingerprint(handle);
    const key = JSON.stringify([binding.path, binding.organizationId, binding.branchId, version]);
    if (index?.key !== key) index = { key, ready: buildIndex(handle, binding, version) };
    const current = index;
    try {
      return await current.ready;
    } catch (error) {
      if (index === current) index = undefined;
      throw error;
    }
  } finally {
    await handle.close();
  }
}

const calendarDay = z.iso.date();

export async function readImportedTradeWindow(
  organizationId: string,
  windows: readonly { id: string; first: string; last: string }[]
): Promise<{ days: ImportedTrade['days']; coverage: { from: string; to: string } | null } | null> {
  const binding = configuredTrade(organizationId);
  if (!binding) return null;
  const window = windows.find((w) => w.id === binding.branchId);
  if (!window) return null;
  const { trade, coverage } = await readSelection(binding, window);
  return { days: trade.days, coverage };
}

async function readSelection(binding: Binding, window?: TradeWindow) {
  try {
    const range = window === undefined ? undefined : validateWindow(window);
    const file = await reportIndex(binding);
    const from = file.days[0]?.date;
    return {
      trade: {
        ...file,
        days: range ? selectDays(file.days, range) : file.days.map((day) => ({ ...day })),
      },
      coverage: from ? { from, to: file.lastImportedDay } : null,
    };
  } catch {
    throw unavailable();
  }
}

function validateWindow({ first, last }: TradeWindow) {
  calendarDay.parse(first);
  calendarDay.parse(last);
  if (first > last || dashboardRangeTooLong(first, last)) throw new RangeError('Invalid period');
  return { first, last };
}

function selectDays(days: ImportedTrade['days'], { first, last }: TradeWindow) {
  let start = 0;
  let end = days.length;
  while (start < end) {
    const mid = Math.floor((start + end) / 2);
    if (days[mid]!.date < first) start = mid + 1;
    else end = mid;
  }
  const selected: ImportedTrade['days'] = [];
  for (let i = start; i < days.length && days[i]!.date <= last; i++) selected.push({ ...days[i]! });
  return selected;
}
