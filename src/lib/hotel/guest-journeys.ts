import { z } from 'zod';
import type { HotelReservationStatus } from '@/generated/prisma/enums';
import { hotelExtraOfferPriceMinor } from './extras';
import { derivePostingMoney } from './folio-ledger';
import {
  HOTEL_JOURNEY_CHANNELS,
  HOTEL_JOURNEY_CONSENT_PURPOSES,
  HOTEL_JOURNEY_LANGUAGES,
  type HotelJourneyMomentValue,
  type HotelJourneyConsentEvent,
  type HotelJourneyLanguageValue,
} from './journey-templates';

export const guestConsentInput = z.object({
  purpose: z.enum(HOTEL_JOURNEY_CONSENT_PURPOSES),
  channel: z.enum(HOTEL_JOURNEY_CHANNELS),
  language: z.enum(HOTEL_JOURNEY_LANGUAGES),
  granted: z.boolean(),
  evidence: z.string().trim().min(3).max(250),
  expectedVersion: z.number().int().nonnegative(),
});
export const campaignMoments = ['IN_STAY', 'REVIEW_REQUEST'] as const;

type Consent = HotelJourneyConsentEvent & { language: HotelJourneyLanguageValue };
export function latestGuestConsents(
  events: readonly (Omit<Consent, 'purpose'> & { purpose: string })[]
): Consent[] {
  const latest = new Map<string, Consent>();
  for (const row of events) {
    const purpose = row.purpose;
    if (purpose !== 'MARKETING' && purpose !== 'SERVICE') continue;
    const key = purpose + ':' + row.channel;
    if ((latest.get(key)?.version ?? 0) < row.version) latest.set(key, { ...row, purpose });
  }
  return Array.from(latest.values());
}

export function eligibleJourneyMoments(
  status: HotelReservationStatus,
  arrival: string,
  departure: string,
  today: string
): HotelJourneyMomentValue[] {
  const until = (day: string) => (Date.parse(day) - Date.parse(today)) / 86400000;
  if (status === 'CONFIRMED' && arrival >= today) {
    return until(arrival) <= 1
      ? ['BOOKING_CONFIRMED', 'PRE_ARRIVAL_UPSELL', 'SELF_CHECKIN']
      : ['BOOKING_CONFIRMED', 'PRE_ARRIVAL_UPSELL'];
  }
  if (status === 'CHECKED_IN') {
    if (departure <= today) return ['EXPRESS_CHECKOUT'];
    return arrival === today ? ['WELCOME', 'IN_STAY'] : ['IN_STAY'];
  }
  if (status === 'CHECKED_OUT' && departure <= today && until(departure) >= -7)
    return ['INVOICE', 'REVIEW_REQUEST'];
  return [];
}

export function hotelOfferPrice(extra: {
  active: boolean;
  recurring: string;
  upsellable: boolean;
  priceMinor: number;
  upsellPriceMinor: number | null;
  postingRule: unknown;
}) {
  const unitMinor = hotelExtraOfferPriceMinor(extra);
  if (!extra.active || extra.recurring !== 'NONE' || unitMinor === null) return null;
  const rule = z
    .object({ taxBasisPoints: z.number().int().min(0).max(10000) })
    .safeParse(extra.postingRule);
  if (!rule.success) return null;
  const price = derivePostingMoney({ unitMinor, taxBasisPoints: rule.data.taxBasisPoints }, 1);
  return price.grossMinor <= 2147483647 ? price : null;
}
