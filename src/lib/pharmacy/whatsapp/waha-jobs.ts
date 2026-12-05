import type { Prisma } from '@/generated/prisma/client';
import { WAHA_NOTICE_MAX_WAIT_MS, WAHA_RECEIPT_MAX_WAIT_MS } from './waha-hold';
import { withPlatformDb } from '@/lib/tenancy/scoped-db';
import {
  bindWhatsAppTenant,
  isWhatsAppSenderConnected,
  readWhatsAppConfig,
  type WhatsAppConfig,
} from './provider';

// Keep the scheduler response identical to a single run, including the nested SMS totals.
type Summary = Record<string, number | boolean | string[] | Record<string, number>> & {
  scanned: number;
};
function addSummary(total: Summary, part: Summary) {
  for (const [field, value] of Object.entries(part)) {
    const prior = total[field];
    if (typeof value === 'number') total[field] = (typeof prior === 'number' ? prior : 0) + value;
    else if (typeof value === 'boolean') total[field] = value || prior === true;
    else if (Array.isArray(value))
      total[field] = [...new Set([...(Array.isArray(prior) ? prior : []), ...value])];
    else {
      const counts = typeof prior === 'object' && !Array.isArray(prior) ? prior : {};
      for (const [key, count] of Object.entries(value)) counts[key] = (counts[key] ?? 0) + count;
      total[field] = counts;
    }
  }
}

// Discover organizations only. Session credentials are always read inside an individual tenant scope.
export async function runSenderJob(
  limit: number,
  job: (options: {
    limit: number;
    config?: WhatsAppConfig;
    connected?: boolean;
  }) => Promise<Summary>,
  options: { deferredDue?: { kinds: string[]; now: Date } } = {}
) {
  const config = readWhatsAppConfig();
  if (config.provider !== 'waha') return job({ limit });
  let remaining = Math.max(1, Math.min(500, Math.floor(limit)));
  const due = options.deferredDue;
  const pending: Prisma.PharmacyMessageLogWhereInput | undefined = due
    ? {
        kind: { in: due.kinds },
        status: 'DEFERRED',
        OR: [
          { earliestSendAt: { lte: due.now } },
          {
            kind: 'RECEIPT_LINK',
            createdAt: { lte: new Date(+due.now - WAHA_RECEIPT_MAX_WAIT_MS) },
          },
          {
            kind: { not: 'RECEIPT_LINK' },
            createdAt: { lte: new Date(+due.now - WAHA_NOTICE_MAX_WAIT_MS) },
          },
        ],
      }
    : undefined;
  let total: Summary | undefined;
  let cursor: string | undefined;
  do {
    const page: { id: string }[] = await withPlatformDb((db) =>
      db.organization.findMany({
        where: {
          vertical: 'PHARMACY',
          isDemo: false,
          pharmacyWahaConnected: true,
          ...(cursor ? { id: { gt: cursor } } : {}),
          ...(pending ? { pharmacyMessageLogs: { some: pending } } : {}),
        },
        orderBy: { id: 'asc' },
        select: { id: true },
        take: 100,
      })
    );
    for (const { id } of page) {
      const tenantConfig = bindWhatsAppTenant(config, id);
      const connected = await isWhatsAppSenderConnected(tenantConfig);
      if (!connected) continue;
      const part = await job({ limit: remaining, config: tenantConfig, connected });
      remaining -= part.scanned;
      if (total) addSummary(total, part);
      else total = part;
      if (remaining <= 0) return total;
    }
    cursor = page.length === 100 ? page[99].id : undefined;
  } while (cursor);
  return total ?? job({ limit, config });
}
