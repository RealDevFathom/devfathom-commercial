import 'server-only';

import { computeRoomNightTax, publishedHotelTaxProfileSchema } from '@/lib/hotel/tax';
import { applyHotelModeDefaults } from '@/lib/hotel/modes';
import { readHotelModeOverrides } from '@/lib/hotel/mode-overrides';
import type { HotelPropertyMode } from '@/generated/prisma/client';
import { Prisma } from '@/generated/prisma/client';
import { quoteStay, type NightQuote, type RateScope } from '@/lib/hotel/rates';

/**
 * The one pricing model. A stay is priced from the rate plan's published,
 * effective-dated `hotel_rate_plan_prices` rows and the plan's own
 * `taxBasisPoints` — for a quote and for a booking alike, so what a guest is
 * quoted is what the reservation snapshots.
 */
export type RateQuoteDb = { $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T> };

export type StayPriceRequest = {
  roomTypeId: string;
  ratePlanId: string;
  arrivalDate: string;
  departureDate: string;
  adults?: number;
};

export type PricedStay = {
  billingCycle?: string;
  mealPlanId?: string | null;
  ratePlanId: string;
  roomTypeId: string;
  currency: string;
  taxBasisPoints: number;
  nights: NightQuote[];
  netMinor: bigint;
  taxMinor: bigint;
  totalMinor: bigint;
  /** The published price rows that priced the stay; a booking marks them used. */
  priceIds: string[];
};

type PriceRow = { stayDate: Date; netMinor: bigint; taxBasisPoints: number; priceId: string };
type PlanRow = {
  id: string;
  currency: string;
  taxBasisPoints: number;
  baseAdults: number;
  extraAdultMinor: number;
  minimumNights: number;
  billingCycle: string;
  mealPlanId: string | null;
  taxConfiguration: unknown;
  mode: HotelPropertyMode;
  modeOverrides: unknown;
};

const dateOnly = (value: Date) => value.toISOString().slice(0, 10);

function priceLoader(
  db: RateQuoteDb
): (input: Parameters<RateScope['loadPrices']>[0]) => Promise<PriceRow[]> {
  return (scope) =>
    db.$queryRaw<PriceRow[]>(Prisma.sql`
      SELECT night.day AS "stayDate", p."netMinor", rp."taxBasisPoints", p.id AS "priceId"
      FROM (
        SELECT generate_series(
          ${dateOnly(scope.arrival)}::date,
          ${dateOnly(scope.departure)}::date - 1,
          interval '1 day'
        )::date AS day
      ) night
      JOIN LATERAL (
        SELECT candidate.id, candidate."netMinor", candidate."ratePlanId"
        FROM hotel_rate_plan_prices candidate
        WHERE candidate."organizationId" = ${scope.organizationId}
          AND candidate."branchId" = ${scope.branchId}
          AND candidate."roomTypeId" = ${scope.roomTypeId}
          AND candidate."ratePlanId" = ${scope.ratePlanId}
          AND candidate.published = true
          AND night.day BETWEEN candidate."validFrom" AND candidate."validTo"
        ORDER BY candidate."createdAt" DESC, candidate.id DESC
        LIMIT 1
      ) p ON true
      JOIN hotel_rate_plans rp
        ON rp."organizationId" = ${scope.organizationId}
       AND rp."branchId" = ${scope.branchId}
       AND rp.id = p."ratePlanId"
       AND rp."roomTypeId" = ${scope.roomTypeId}
       AND rp.active = true
      ORDER BY night.day`);
}

/**
 * Prices a stay for one property. Returns null when the plan is not an active
 * plan of this property for this room type; throws RangeError when a night has
 * no published price. `lock` takes a share lock on the plan row so its terms
 * cannot change under a booking.
 */
export async function priceStay(
  db: RateQuoteDb,
  scope: { organizationId: string; branchId: string },
  request: StayPriceRequest,
  options: { lock?: boolean } = {}
): Promise<PricedStay | null> {
  const lock = options.lock ? Prisma.sql`FOR SHARE` : Prisma.empty;
  const plans = await db.$queryRaw<PlanRow[]>(Prisma.sql`
    SELECT rp.id, rp.currency, rp."taxBasisPoints", rp."billingCycle", rp."minimumNights",
      rp."mealPlanId", rp."extraAdultMinor", rt."baseAdults", p."taxConfiguration", p.mode, p."modeOverrides"
    FROM hotel_rate_plans rp
    JOIN hotel_properties p ON p."organizationId"=rp."organizationId" AND p."branchId"=rp."branchId"
      AND p.active AND p.currency=rp.currency
    JOIN hotel_room_types rt ON rt."organizationId"=rp."organizationId" AND rt."branchId"=rp."branchId"
      AND rt.id=rp."roomTypeId" AND rt.active
    WHERE rp."organizationId" = ${scope.organizationId}
      AND rp."branchId" = ${scope.branchId}
      AND rp.id = ${request.ratePlanId}
      AND rp."roomTypeId" = ${request.roomTypeId}
      AND rp.active
      AND (rp."mealPlanId" IS NULL OR EXISTS (SELECT 1 FROM hotel_meal_plans m WHERE
        m."organizationId"=rp."organizationId" AND m."branchId"=rp."branchId" AND m.id=rp."mealPlanId" AND m.active))
    ${lock}`);
  const plan = plans[0];
  if (!plan) return null;
  const config = applyHotelModeDefaults(plan.mode, readHotelModeOverrides(plan.modeOverrides));
  if (!config.billingCycles.some((c) => c === plan.billingCycle)) return null;
  const profile = publishedHotelTaxProfileSchema.safeParse(plan.taxConfiguration);
  if (!profile.success || profile.data.roomServicesTaxBps !== plan.taxBasisPoints)
    throw new RangeError('Publish a rate plan matching the current property tax profile.');
  const load = priceLoader(db);
  let loaded: PriceRow[] = [];
  const quote = await quoteStay(
    {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      loadPrices: async (input) => {
        loaded = await load(input);
        return loaded;
      },
    },
    request.roomTypeId,
    request.ratePlanId,
    new Date(`${request.arrivalDate}T00:00:00Z`),
    new Date(`${request.departureDate}T00:00:00Z`)
  );
  if (quote.nights.length < plan.minimumNights)
    throw new RangeError('The stay is shorter than the minimum for this rate.');
  if (plan.billingCycle === 'SLOT' && quote.nights.length !== 1)
    throw new RangeError('Day use must end on the same day.');
  const occupancy =
    BigInt(Math.max(0, (request.adults ?? 1) - plan.baseAdults)) * BigInt(plan.extraAdultMinor);
  // Prorate long stays by service day. Allocate remainders to the first days
  // of the period so the daily postings add back to exactly one period price.
  const nights = quote.nights.map((night) => {
    const date = new Date(night.date + 'T00:00:00Z');
    const days =
      plan.billingCycle === 'MONTHLY'
        ? new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
        : plan.billingCycle === 'WEEKLY'
          ? 7
          : 1;
    const offset =
      plan.billingCycle === 'MONTHLY' ? date.getUTCDate() - 1 : (date.getUTCDay() + 6) % 7;
    const amount = night.netMinor + occupancy;
    const daily = amount / BigInt(days) + BigInt(BigInt(offset) < amount % BigInt(days));
    if (daily > BigInt(2147483647)) throw new RangeError('Daily amount exceeds the journal limit.');
    const tax = computeRoomNightTax(profile.data, Number(daily));
    if (tax.grossMinor > 2147483647)
      throw new RangeError('Daily amount exceeds the journal limit.');
    return {
      date: night.date,
      netMinor: BigInt(tax.netMinor),
      taxMinor: BigInt(tax.taxMinor),
      totalMinor: BigInt(tax.grossMinor),
    };
  });
  return {
    billingCycle: plan.billingCycle,
    mealPlanId: plan.mealPlanId,
    ratePlanId: plan.id,
    roomTypeId: request.roomTypeId,
    currency: plan.currency,
    taxBasisPoints: plan.taxBasisPoints,
    nights,
    netMinor: nights.reduce((s, n) => s + n.netMinor, BigInt(0)),
    taxMinor: nights.reduce((s, n) => s + n.taxMinor, BigInt(0)),
    totalMinor: nights.reduce((s, n) => s + n.totalMinor, BigInt(0)),
    priceIds: [...new Set(loaded.map((row) => row.priceId))],
  };
}
