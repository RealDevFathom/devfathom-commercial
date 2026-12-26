import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import type { HotelProperty } from '@/generated/prisma/client';
import { hasModule } from '@/lib/entitlements';
import { recordHotelAudit } from '@/lib/hotel/audit';
import {
  campaignMoments,
  guestConsentInput,
  hotelOfferPrice,
  latestGuestConsents,
} from '@/lib/hotel/guest-journeys';
import { canSendJourneyMessage, parseJourneySettings } from '@/lib/hotel/journey-templates';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import { businessDate, journalCharge } from '../hotel-accounting';
import { guestStay, journeyScope, moneyMoments, runGuestJourney } from '../hotel-journeys';
import {
  currentProperty,
  withLockedProperty,
  type PropertyContext,
} from '../hotel-property-context';
import { hotelPropertySelectionInput } from '../hotel-property-scope';
import { capabilityProcedure, router } from '../trpc';

const permission = 'hotel:marketing';
const access = capabilityProcedure(permission);
const write = access.meta(refuseSupportSession);
const id = z.string().trim().min(1).max(191);
const selected = hotelPropertySelectionInput.extend({ reservationId: id });
const campaign = hotelPropertySelectionInput.extend({ templateId: id });
function conflict(message: string): never {
  throw new TRPCError({ code: 'CONFLICT', message });
}
function requireModules(ctx: PropertyContext, campaign = false) {
  if (
    !hasModule(ctx.entitlements, 'hotel-upsell') ||
    (campaign && !hasModule(ctx.entitlements, 'hotel-marketing'))
  )
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Check the guest journey and campaign modules for this workspace.',
    });
}
async function mayPost(ctx: PropertyContext, branchId: string) {
  if (!hasModule(ctx.entitlements, 'hotel-folio')) return false;
  try {
    await currentProperty(ctx, branchId, 'hotel:folio');
    return true;
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'FORBIDDEN') return false;
    throw error;
  }
}
const actor = (ctx: PropertyContext) => ctx.session!.user.id;

export const hotelJourneysRouter = router({
  stays: access
    .input(hotelPropertySelectionInput.extend({ search: z.string().trim().max(120).optional() }))
    .query(async ({ ctx, input }) => {
      requireModules(ctx);
      const p = await currentProperty(ctx, input.branchId, permission);
      const contains = input.search;
      return ctx.db.hotelReservation.findMany({
        where: {
          ...journeyScope(p),
          ...(contains
            ? {
                OR: [
                  { confirmationNumber: { contains, mode: 'insensitive' } },
                  { primaryGuest: { firstName: { contains, mode: 'insensitive' } } },
                  { primaryGuest: { lastName: { contains, mode: 'insensitive' } } },
                ],
              }
            : {}),
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        take: 50,
        select: {
          id: true,
          confirmationNumber: true,
          primaryGuest: { select: { firstName: true, lastName: true } },
        },
      });
    }),
  detail: access.input(selected).query(async ({ ctx, input }) => {
    requireModules(ctx);
    const p = await currentProperty(ctx, input.branchId, permission);
    const where = journeyScope(p);
    const stay = await guestStay(ctx.db, p, input.reservationId);
    const finance = await mayPost(ctx, input.branchId);
    // A stay can have one offer per extra. Completed and expired offers
    // stay visible in history but cannot be prepared a second time.
    const offered = new Set(stay.offers.map((offer) => offer.extraId));
    const extras = await ctx.db.hotelExtra.findMany({
      where: { ...where, active: true, upsellable: true, recurring: 'NONE' },
      select: {
        id: true,
        name: true,
        priceMinor: true,
        upsellPriceMinor: true,
        active: true,
        upsellable: true,
        recurring: true,
        postingRule: true,
      },
      orderBy: { name: 'asc' },
    });
    const outbox = await ctx.db.hotelJourneyMessage.findMany({
      where: {
        ...where,
        reservationId: stay.id,
        ...(!finance ? { template: { moment: { notIn: moneyMoments } } } : {}),
      },
      select: {
        id: true,
        subject: true,
        body: true,
        createdAt: true,
        template: { select: { moment: true, channel: true, language: true, version: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    const approved = await ctx.db.hotelJourneyTemplate.count({
      where: { ...where, status: 'APPROVED' },
    });
    return {
      approved,
      finance,
      outbox,
      quiet: parseJourneySettings(p.journeySettings).quietHours,
      timezone: p.timezone,
      canOffer: stay.status === 'CONFIRMED' && stay.arrivalDate >= new Date(businessDate(p)),
      consents: latestGuestConsents(stay.primaryGuest.consentEvents),
      extras: extras.flatMap((e) => {
        if (offered.has(e.id)) return [];
        const price = hotelOfferPrice(e);
        return price
          ? [{ id: e.id, name: e.name, amount: price.grossMinor, currency: stay.currency }]
          : [];
      }),
      offers: stay.offers.map(
        ({
          id,
          name,
          netMinor,
          taxMinor,
          currency,
          decidedAt,
          expiresAt,
          folioEntryId,
          extra,
        }) => ({
          id,
          name,
          amount: netMinor + taxMinor,
          currency,
          expiresAt,
          status: folioEntryId
            ? 'Accepted'
            : decidedAt
              ? 'Declined'
              : !extra.active || !extra.upsellable || extra.recurring !== 'NONE'
                ? 'Unavailable'
                : expiresAt <= new Date()
                  ? 'Expired'
                  : 'Open',
        })
      ),
    };
  }),
  consent: write.input(selected.extend(guestConsentInput.shape)).mutation(({ ctx, input }) =>
    withLockedProperty(
      ctx,
      input.branchId,
      async (tx, p) => {
        requireModules(tx);
        const stay = await guestStay(tx.db, p, input.reservationId);
        const { purpose, channel, language, granted, evidence, expectedVersion } = input;
        const current = latestGuestConsents(stay.primaryGuest.consentEvents).find(
          (c) => c.purpose === purpose && c.channel === channel
        );
        if ((current?.version ?? 0) !== expectedVersion)
          conflict('Consent has changed. Refresh the guest before recording another decision.');
        const { id } = await tx.db.hotelGuestConsent.create({
          data: {
            ...journeyScope(p),
            guestId: stay.primaryGuest.id,
            purpose,
            channel,
            language,
            granted,
            revokedAt: granted ? null : new Date(),
            evidence,
            version: expectedVersion + 1,
            createdById: actor(tx),
          },
        });
        recordHotelAudit(tx, {
          action: 'hotel.journey.consent',
          entity: { type: 'HotelGuestConsent', id },
          operation: 'CREATE',
          metadata: { branchId: p.branchId, purpose, channel, granted },
        });
        return { id };
      },
      permission
    )
  ),
  run: write.input(selected).mutation(({ ctx, input }) =>
    withLockedProperty(
      ctx,
      input.branchId,
      async (tx, p) => {
        requireModules(tx);
        const stay = await guestStay(tx.db, p, input.reservationId);
        const finance = await mayPost(tx, p.branchId);
        const templates = await tx.db.hotelJourneyTemplate.findMany({
          where: { ...journeyScope(p), status: 'APPROVED' },
          orderBy: { version: 'desc' },
        });
        const result = await runGuestJourney(
          tx.db,
          p,
          actor(tx),
          stay,
          templates,
          finance,
          new Date()
        );
        recordHotelAudit(tx, {
          action: 'hotel.journey.run',
          entity: { type: 'HotelReservation', id: stay.id },
          metadata: { branchId: p.branchId, ...result },
        });
        return result;
      },
      permission
    )
  ),
  offer: write.input(selected.extend({ extraId: id })).mutation(({ ctx, input }) =>
    withLockedProperty(
      ctx,
      input.branchId,
      async (tx, p) => {
        requireModules(tx);
        const where = journeyScope(p);
        const stay = await guestStay(tx.db, p, input.reservationId);
        if (stay.status !== 'CONFIRMED' || stay.arrivalDate < new Date(businessDate(p)))
          conflict('Offers require a confirmed upcoming stay.');
        const extra = await tx.db.hotelExtra.findFirst({
          where: { ...where, id: input.extraId, active: true, upsellable: true },
        });
        const price = extra && hotelOfferPrice(extra);
        if (!extra || !price) conflict('Select a current add-on with valid pricing.');
        const existing = stay.offers.find((o) => o.extraId === extra.id);
        if (existing) return { id: existing.id };
        const { id } = await tx.db.hotelGuestOffer.create({
          data: {
            ...where,
            reservationId: stay.id,
            extraId: extra.id,
            createdById: actor(tx),
            name: extra.name,
            currency: stay.currency,
            netMinor: price.netMinor,
            taxMinor: price.taxMinor,
            expiresAt: new Date(Date.now() + 86400000),
          },
        });
        recordHotelAudit(tx, {
          action: 'hotel.offer.create',
          entity: { type: 'HotelGuestOffer', id },
          operation: 'CREATE',
          metadata: { branchId: p.branchId, reservationId: stay.id },
        });
        return { id };
      },
      permission
    )
  ),
  decide: write
    .input(selected.extend({ offerId: id, accept: z.boolean() }))
    .mutation(({ ctx, input }) =>
      withLockedProperty(
        ctx,
        input.branchId,
        async (tx, p) => {
          requireModules(tx);
          const where = journeyScope(p);
          if (input.accept && !(await mayPost(tx, p.branchId)))
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Posting an accepted offer requires folio access.',
            });
          const stay = await guestStay(tx.db, p, input.reservationId);
          const offer = stay.offers.find((o) => o.id === input.offerId);
          if (!offer)
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Choose an offer on this stay.' });
          const now = new Date();
          if (offer.decidedAt) {
            if (Boolean(offer.folioEntryId) !== input.accept)
              conflict('This offer already has a different decision.');
            return { id: offer.id };
          }
          if (
            stay.status !== 'CONFIRMED' ||
            offer.expiresAt <= now ||
            !offer.extra.active ||
            !offer.extra.upsellable ||
            offer.extra.recurring !== 'NONE' ||
            stay.arrivalDate < new Date(businessDate(p))
          )
            conflict('This offer is no longer available.');
          const actorId = actor(tx);
          let folioEntryId: string | null = null;
          if (input.accept) {
            const f = await tx.db.hotelFolio.findFirst({
              where: { ...where, reservationId: stay.id, status: 'OPEN', currency: offer.currency },
            });
            if (!f) conflict('This stay needs an open folio in the quoted currency.');
            const entry = await tx.db.hotelFolioEntry.create({
              data: {
                ...where,
                folioId: f.id,
                kind: 'EXTRA',
                catalogItemId: offer.extraId,
                description: offer.name,
                quantity: 1,
                unitMinor: offer.netMinor,
                netMinor: offer.netMinor,
                taxMinor: offer.taxMinor,
                grossMinor: offer.netMinor + offer.taxMinor,
                currency: offer.currency,
                createdById: actorId,
                sourceKey: 'offer:' + offer.id,
              },
            });
            folioEntryId = entry.id;
            await journalCharge(tx.db, { ...where, actorId }, entry.id);
          }
          const changed = await tx.db.hotelGuestOffer.updateMany({
            where: { ...where, id: offer.id, reservationId: stay.id, decidedAt: null },
            data: { decidedAt: now, decidedById: actorId, folioEntryId },
          });
          if (changed.count !== 1) conflict('Refresh this stay and check its offer history.');
          recordHotelAudit(tx, {
            action: 'hotel.offer.decide',
            entity: { type: 'HotelGuestOffer', id: offer.id },
            metadata: { branchId: p.branchId, accepted: input.accept, folioEntryId },
          });
          return { id: offer.id };
        },
        permission
      )
    ),
});

async function audience(tx: PropertyContext, p: HotelProperty, templateId: string, now: Date) {
  const where = journeyScope(p);
  const template = await tx.db.hotelJourneyTemplate.findFirst({
    where: { ...where, id: templateId, status: 'APPROVED', moment: { in: [...campaignMoments] } },
  });
  if (!template) conflict('Choose an approved in-stay message or review request.');
  const today = new Date(businessDate(p));
  const candidates = await tx.db.hotelReservation.findMany({
    where: {
      ...where,
      ...(template.moment === 'IN_STAY'
        ? { status: 'CHECKED_IN', departureDate: { gt: today } }
        : {
            status: 'CHECKED_OUT',
            departureDate: { lte: today, gte: new Date(today.getTime() - 7 * 86400000) },
          }),
      messages: {
        none: { ...where, dispatchKey: template.moment + ':' + template.channel + ':stay' },
      },
      primaryGuest: {
        consentEvents: { some: { ...where, purpose: 'MARKETING', channel: template.channel } },
      },
    },
    select: {
      id: true,
      confirmationNumber: true,
      primaryGuestId: true,
      primaryGuest: {
        select: {
          consentEvents: {
            where: { ...where, purpose: 'MARKETING', channel: template.channel },
            orderBy: { version: 'desc' },
            take: 1,
            select: {
              channel: true,
              language: true,
              version: true,
              granted: true,
              revokedAt: true,
              purpose: true,
            },
          },
        },
      },
    },
    orderBy: [{ departureDate: 'desc' }, { id: 'asc' }],
  });
  const guests = new Set<string>();
  const eligible = [];
  let quiet = 0;
  for (const stay of candidates) {
    if (guests.has(stay.primaryGuestId)) continue;
    const consentEvents = latestGuestConsents(stay.primaryGuest.consentEvents);
    if (consentEvents[0]?.language !== template.language) continue;
    const gate = canSendJourneyMessage({
      template,
      consentEvents,
      now,
      timezone: p.timezone,
      journeySettings: p.journeySettings,
    });
    if (!gate.ok) {
      if (gate.reason === 'QUIET_HOURS') quiet++;
      continue;
    }
    guests.add(stay.primaryGuestId);
    eligible.push({ id: stay.id, code: stay.confirmationNumber });
  }
  return { template, eligible, quiet };
}

export const hotelMarketingRouter = router({
  templates: access.input(hotelPropertySelectionInput).query(async ({ ctx, input }) => {
    requireModules(ctx, true);
    const p = await currentProperty(ctx, input.branchId, permission);
    return ctx.db.hotelJourneyTemplate.findMany({
      where: { ...journeyScope(p), moment: { in: [...campaignMoments] }, status: 'APPROVED' },
      select: { id: true, moment: true, channel: true, language: true, version: true, body: true },
      orderBy: { moment: 'asc' },
    });
  }),
  preview: access.input(campaign).query(async ({ ctx, input }) => {
    requireModules(ctx, true);
    const p = await currentProperty(ctx, input.branchId, permission);
    const { eligible, quiet } = await audience(ctx, p, input.templateId, new Date());
    return { recipients: eligible.slice(0, 25), total: eligible.length, quiet };
  }),
  launch: write
    .input(campaign.extend({ reservationIds: z.array(id).min(1).max(25) }))
    .mutation(({ ctx, input }) =>
      withLockedProperty(
        ctx,
        input.branchId,
        async (tx, p) => {
          requireModules(tx, true);
          const now = new Date();
          const { template, eligible } = await audience(tx, p, input.templateId, now);
          const selected = eligible.filter((stay) => input.reservationIds.includes(stay.id));
          let rendered = 0;
          for (const recipient of selected) {
            const stay = await guestStay(tx.db, p, recipient.id);
            const result = await runGuestJourney(tx.db, p, actor(tx), stay, [template], false, now);
            rendered += result.rendered;
          }
          recordHotelAudit(tx, {
            action: 'hotel.marketing.launch',
            entity: { type: 'HotelJourneyTemplate', id: template.id },
            metadata: { branchId: p.branchId, rendered },
          });
          return { rendered, skipped: input.reservationIds.length - rendered };
        },
        permission
      )
    ),
});
