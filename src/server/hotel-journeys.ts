import 'server-only';
import { TRPCError } from '@trpc/server';
import type { HotelJourneyTemplate, HotelProperty, Prisma } from '@/generated/prisma/client';
import { calculateFolioBalance } from '@/lib/hotel/folios';
import { eligibleJourneyMoments, latestGuestConsents } from '@/lib/hotel/guest-journeys';
import {
  canSendJourneyMessage,
  journeyConsentPurpose,
  renderJourneyTemplate,
  type HotelJourneyMomentValue,
} from '@/lib/hotel/journey-templates';
import { businessDate, iso } from './hotel-accounting';

export const moneyMoments: HotelJourneyMomentValue[] = [
  'BOOKING_CONFIRMED',
  'EXPRESS_CHECKOUT',
  'INVOICE',
];
export const journeyScope = ({ organizationId, branchId }: HotelProperty) => ({
  organizationId,
  branchId,
});
export const missingStay = () =>
  new TRPCError({ code: 'NOT_FOUND', message: 'Choose a reservation at this property.' });

export async function guestStay(db: Prisma.TransactionClient, p: HotelProperty, id: string) {
  const where = journeyScope(p);
  const stay = await db.hotelReservation.findFirst({
    where: { ...where, id },
    select: {
      id: true,
      status: true,
      confirmationNumber: true,
      arrivalDate: true,
      departureDate: true,
      currency: true,
      room: { select: { number: true, roomType: { select: { name: true } } } },
      primaryGuest: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          consentEvents: {
            where,
            select: {
              purpose: true,
              channel: true,
              language: true,
              granted: true,
              revokedAt: true,
              version: true,
            },
          },
        },
      },
      offers: {
        where,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          name: true,
          extraId: true,
          currency: true,
          netMinor: true,
          taxMinor: true,
          expiresAt: true,
          decidedAt: true,
          folioEntryId: true,
          extra: { select: { active: true, upsellable: true, recurring: true } },
        },
      },
    },
  });
  if (!stay) throw missingStay();
  return stay;
}

type Stay = Awaited<ReturnType<typeof guestStay>>;
type Offer = Stay['offers'][number];
const printed = (minor: number | bigint, currency: string) =>
  currency + ' ' + (Number(minor) / 100).toFixed(2);

async function messageFacts(
  db: Prisma.TransactionClient,
  p: HotelProperty,
  stay: Stay,
  template: HotelJourneyTemplate,
  offer?: Offer
) {
  const where = journeyScope(p);
  const ur = template.language === 'UR';
  // Guest links require an expiring secret. Never persist a bearer token in a
  // message, even in a sandbox. The public path is safe for previews.
  const publicPath = '/book/' + encodeURIComponent(p.bookingEngineSlug);
  const privateLink = ur ? '[محفوظ مہمان لنک]' : '[private guest link]';
  const checkIn = iso(stay.arrivalDate),
    checkOut = iso(stay.departureDate);
  const values: Record<string, string | number> = {
    guest_name: stay.primaryGuest.firstName + ' ' + stay.primaryGuest.lastName,
    property_name: p.name,
    property_phone: ur ? '[استقبالیہ]' : '[reception]',
    reservation_code: stay.confirmationNumber,
    room_number: stay.room?.number ?? '',
    room_type: stay.room?.roomType.name ?? '',
    check_in_date: checkIn,
    check_out_date: checkOut,
    check_in_time: p.checkInTime,
    check_out_time: p.checkOutTime,
    nights: (stay.departureDate.getTime() - stay.arrivalDate.getTime()) / 86400000,
    wifi_network: ur ? '[نیٹ ورک]' : '[network]',
    wifi_password: ur ? '[پاس ورڈ]' : '[private]',
    stay_page_link: privateLink,
    checkin_link: privateLink,
    checkout_link: privateLink,
    invoice_link: privateLink,
    checkin_expires_at: checkIn + ' ' + p.checkInTime,
    review_link: publicPath,
  };
  if (offer)
    Object.assign(values, {
      offer_name: offer.name,
      offer_description: ur ? 'ایک اضافی خدمت' : 'one additional service',
      offer_price: printed(offer.netMinor + offer.taxMinor, offer.currency),
      offer_link: privateLink,
      offer_expires_at: offer.expiresAt.toLocaleString(ur ? 'ur-PK' : 'en-PK', {
        timeZone: p.timezone,
      }),
    });
  if (moneyMoments.includes(template.moment)) {
    const folio = await db.hotelFolio.findFirstOrThrow({
      where: { ...where, reservationId: stay.id },
      select: {
        folioNumber: true,
        currency: true,
        entries: { where, select: { currency: true, grossMinor: true, reversesEntryId: true } },
        payments: { where, select: { currency: true, direction: true, amountMinor: true } },
      },
    });
    const amount = await db.hotelReservationStayUnit.aggregate({
      where: { ...where, reservationId: stay.id },
      _sum: { totalMinor: true },
    });
    Object.assign(values, {
      total_amount: printed(amount._sum.totalMinor ?? 0, stay.currency),
      balance_due: printed(
        calculateFolioBalance(folio.currency, folio.entries, folio.payments),
        folio.currency
      ),
      invoice_number: folio.folioNumber,
      invoice_total: printed(
        calculateFolioBalance(folio.currency, folio.entries, []),
        folio.currency
      ),
    });
  }
  return values;
}

/** Run under the property lock. Derive every due moment from today's actual stay
 * state, so a prior preview never authorizes a dispatch after cancellation or
 * withdrawal. Quiet hours leave the moment pending until the next run. */
export async function runGuestJourney(
  db: Prisma.TransactionClient,
  p: HotelProperty,
  actorId: string,
  stay: Stay,
  templates: HotelJourneyTemplate[],
  finance: boolean,
  now: Date
) {
  const where = journeyScope(p);
  const permitted = eligibleJourneyMoments(
    stay.status,
    iso(stay.arrivalDate),
    iso(stay.departureDate),
    businessDate(p)
  );
  const consentEvents = latestGuestConsents(stay.primaryGuest.consentEvents);
  const existing = await db.hotelJourneyMessage.findMany({
    where: { ...where, reservationId: stay.id },
    select: { dispatchKey: true },
  });
  const posted = new Set(existing.map((e) => e.dispatchKey));
  const result = { rendered: 0, deferred: 0, alreadySent: 0 };
  for (const template of templates) {
    const { moment, channel, language } = template;
    if (!permitted.includes(moment) || (!finance && moneyMoments.includes(moment))) continue;
    const consent = consentEvents.find(
      (c) => c.purpose === journeyConsentPurpose(moment) && c.channel === channel
    );
    if (!consent || consent.language !== language) continue;
    const gate = canSendJourneyMessage({
      template,
      consentEvents,
      now,
      timezone: p.timezone,
      journeySettings: p.journeySettings,
    });
    const offers =
      moment === 'PRE_ARRIVAL_UPSELL'
        ? stay.offers.filter(
            (o) =>
              !o.decidedAt &&
              o.expiresAt > now &&
              o.extra.active &&
              o.extra.upsellable &&
              o.extra.recurring === 'NONE'
          )
        : [undefined];
    for (const offer of offers) {
      const dispatchKey = [moment, channel, offer?.id ?? 'stay'].join(':');
      if (posted.has(dispatchKey)) {
        result.alreadySent++;
        continue;
      }
      if (!gate.ok) {
        if (gate.reason === 'QUIET_HOURS') result.deferred++;
        continue;
      }
      const { subject, body } = renderJourneyTemplate(
        template,
        await messageFacts(db, p, stay, template, offer)
      );
      await db.hotelJourneyMessage.create({
        data: {
          ...where,
          reservationId: stay.id,
          templateId: template.id,
          dispatchKey,
          consentVersion: consent.version,
          subject,
          body,
          createdById: actorId,
        },
      });
      posted.add(dispatchKey);
      result.rendered++;
    }
  }
  return result;
}
