import 'server-only';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { lockPrepaidCustomer, readPrepaidAccount } from './prepaid-tiers';
import { billAllocationDiscount } from './bill-discount';
import { BPS, maxDiscountMinorFor, minimumPriceForMargin } from './smart-discount';
import { readDiscountLimits } from './smart-discount-service';

/** DEV-66: the owner's maximum discount and the branch's minimum margin. */
type DiscountLimits = { minMarginBps: number; maxDiscountBps: number };

type Line = {
  id: string;
  createdAt: Date;
  grossMinor: number;
  discountMinor: number;
  tierAllocationDiscounts?: unknown;
  /** DEV-956: each allocation's share of the whole-bill discount, already in discountMinor. */
  lineAllocationDiscounts?: unknown;
  billAllocationDiscounts?: unknown;
  tierDiscountMinor?: number;
  tierName?: string | null;
  discountKind?: string | null;
  approvalPolicy?: string | null;
  approvedByUserId?: string | null;
  medicine: { rx: boolean; restricted: boolean; controlled: boolean };
  allocations: {
    id: string;
    canonicalUnits: number;
    grossMinor?: number | null;
    discountMinor?: number | null;
    lot: { unitCostMinor: number };
  }[];
};
type Sale = {
  id: string;
  organizationId: string;
  branchId: string;
  customerId?: string | null;
  status: string;
  tenders: { createdAt: Date }[];
  lines: Line[];
};
/**
 * The floor applies to every allocated lot, including mixed-cost packs. Regulated lines keep
 * their no-discount rule. DEV-66: the bill-wide tier discount, added to the line's own
 * discount, never exceeds the owner's maximum and never leaves less than the branch's
 * minimum margin on any lot. The sale path always passes the stored limits.
 */
export function prepaidLineDiscount(
  line: Line,
  basisPoints: number,
  billShareMinor?: number,
  limits: DiscountLimits = { minMarginBps: 0, maxDiscountBps: BPS }
) {
  if (
    line.medicine.rx ||
    line.medicine.restricted ||
    line.medicine.controlled ||
    basisPoints <= 0 ||
    line.allocations.some((a) => a.grossMinor == null || a.discountMinor == null)
  )
    return { amountMinor: 0, allocations: line.allocations.map(() => 0) };
  const desired =
    billShareMinor ?? Math.floor(((line.grossMinor - line.discountMinor) * basisPoints) / 10000);
  // DEV-956: a lot's whole-bill share is already taken off its price before the tier prices it.
  const capacities = line.allocations.map((a) =>
    Math.max(
      0,
      (a.grossMinor ?? 0) -
        (a.discountMinor ?? 0) -
        billAllocationDiscount(line.lineAllocationDiscounts, a.id) -
        billAllocationDiscount(line.billAllocationDiscounts, a.id) -
        minimumPriceForMargin(a.canonicalUnits * a.lot.unitCostMinor, limits.minMarginBps)
    )
  );
  const capacity = capacities.reduce((sum, n) => sum + n, 0);
  const underMaximum = Math.max(
    0,
    maxDiscountMinorFor(line.grossMinor, limits.maxDiscountBps) - line.discountMinor
  );
  // U17: a negative apportioned share is no discount, never a surcharge.
  const amountMinor = Math.max(0, Math.min(desired, capacity, underMaximum));
  let cumulative = 0;
  const allocations = capacities.map((n) => {
    const before = cumulative;
    cumulative += n;
    return capacity
      ? Number((BigInt(amountMinor) * BigInt(cumulative)) / BigInt(capacity)) -
          Number((BigInt(amountMinor) * BigInt(before)) / BigInt(capacity))
      : 0;
  });
  return { amountMinor, allocations };
}
/**
 * Quotes do not write. A tender freezes the same prices under the customer lock. A line already
 * on the bill when a payment was taken is never repriced, so earlier payments can never exceed
 * the bill; a line added after the newest payment is priced at the next quote and tender.
 */
export async function pricePrepaidSale<T extends Sale>(
  db: ScopedDb,
  sale: T,
  persist = false
): Promise<T> {
  if (sale.status !== 'OPEN' || !sale.customerId) return sale;
  const lastTenderAt = sale.tenders.reduce<number | null>(
    (latest, tender) => Math.max(latest ?? 0, tender.createdAt.getTime()),
    null
  );
  const pending = (line: Line) =>
    !line.tierName && (lastTenderAt === null || line.createdAt.getTime() > lastTenderAt);
  if (!sale.lines.some(pending)) return sale;
  const funded = (row: Awaited<ReturnType<typeof readPrepaidAccount>>) =>
    row && row.balanceMinor > 0 && row.tierName && row.tierVersionId ? row : null;
  let account = funded(await readPrepaidAccount(db, sale.organizationId, sale.customerId));
  if (!account) return sale;
  // A tender freezes prices under the customer lock, re-reading the tier it now holds.
  if (persist) {
    await lockPrepaidCustomer(db, sale.organizationId, sale.customerId);
    account = funded(await readPrepaidAccount(db, sale.organizationId, sale.customerId));
    if (!account) return sale;
  }
  const version = await db.pharmacyPrepaidTierVersion.findFirst({
    where: { id: account.tierVersionId!, organizationId: sale.organizationId },
    select: { actorId: true },
  });
  if (!version) throw new Error('Prepaid tier author unavailable.');
  const limits = await readDiscountLimits(db, sale);
  // The whole-bill share is apportioned in line order, so rounding never loses a paisa.
  const basisPoints = BigInt(account.discountBasisPoints);
  const shares = new Map<string, number>();
  let through = BigInt(0);
  for (const line of [...sale.lines].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)
  )) {
    const before = through;
    through += BigInt(line.grossMinor - line.discountMinor + (line.tierDiscountMinor ?? 0));
    shares.set(
      line.id,
      Number((through * basisPoints) / BigInt(10000) - (before * basisPoints) / BigInt(10000))
    );
  }
  const lines = [];
  for (const line of sale.lines) {
    const discount = pending(line)
      ? prepaidLineDiscount(line, account.discountBasisPoints, shares.get(line.id), limits)
      : { amountMinor: 0, allocations: [] };
    if (!discount.amountMinor) {
      lines.push(line);
      continue;
    }
    const priced = {
      ...line,
      discountMinor: line.discountMinor + discount.amountMinor,
      tierDiscountMinor: discount.amountMinor,
      tierName: account.tierName,
      tierAllocationDiscounts: Object.fromEntries(
        line.allocations.map((a, i) => [a.id, discount.allocations[i]!])
      ),
    };
    if (persist) {
      await db.pharmacySaleLine.update({
        where: { organizationId_id: { organizationId: sale.organizationId, id: line.id } },
        data: {
          discountMinor: priced.discountMinor,
          tierDiscountMinor: priced.tierDiscountMinor,
          tierName: priced.tierName,
          discountKind: (line.discountKind as 'DISCOUNT' | undefined) ?? 'DISCOUNT',
          approvalPolicy: line.approvalPolicy ?? `prepaid-tier:${account.tierVersionId}`,
          approvedByUserId: line.approvedByUserId ?? version.actorId,
          tierAllocationDiscounts: priced.tierAllocationDiscounts,
        },
      });
    }
    lines.push(priced);
  }
  return { ...sale, lines } as T;
}
