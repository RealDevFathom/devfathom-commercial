import {
  journalCharge,
  businessDate,
  postDueCharges,
  checkoutChargeCutoff,
  pendingStayCharges,
} from '../hotel-accounting';
import { randomUUID } from 'node:crypto';

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { Prisma } from '@/generated/prisma/client';
import { recordHotelAudit } from '@/lib/hotel/audit';
import {
  createFolioLedgerService,
  derivePostingMoney,
  folioPostingInput,
} from '@/lib/hotel/folio-ledger';
import { createPrismaFolioLedgerStore, type FolioSqlClient } from '@/lib/hotel/folio-ledger-store';
import { applyHotelModeDefaults } from '@/lib/hotel/modes';
import { readHotelModeOverrides } from '@/lib/hotel/mode-overrides';
import { calculateFolioBalance, folioDates } from '@/lib/hotel/folios';
import { reservationRequestHash } from '@/lib/hotel/reservations';
import {
  currentProperty,
  hasSqlState,
  withLockedProperty,
  type HotelCapability,
  type PropertyContext,
} from '@/server/hotel-property-context';
import { hotelPropertySelectionInput } from '@/server/hotel-property-scope';
import { capabilityProcedure, router } from '../trpc';

/**
 * FOL-01 over the single `hotel_folio_entries` ledger. Reads and posting need
 * `hotel:folio`; a reversal is an adjustment and needs `hotel:folio-adjust`.
 * Each is re-checked against the selected property before any ledger query.
 */
const folio = capabilityProcedure('hotel:folio');
const adjust = capabilityProcedure('hotel:folio-adjust');

const folioIdInput = hotelPropertySelectionInput
  .extend({ folioId: z.string().trim().min(1).max(191) })
  .strict();
/**
 * A posting carries a client-chosen idempotency key, bound to the canonical
 * request: a retry or a double click replays the first posting instead of
 * charging twice, and reusing the key for a different posting is a conflict.
 */
export const folioPostExtraInput = hotelPropertySelectionInput
  .extend(folioPostingInput.shape)
  .extend({ idempotencyKey: z.string().trim().min(8).max(128) })
  .strict();
export const FOLIO_POST_EXTRA_OPERATION = 'folio.postExtra';
export const folioReverseInput = hotelPropertySelectionInput
  .extend({ entryId: z.string().trim().min(1).max(191), reason: z.string().trim().min(3).max(500) })
  .strict();

function actorId(ctx: { session: { user?: { id?: string } } | null }): string {
  const value = ctx.session?.user?.id;
  if (!value) throw new TRPCError({ code: 'UNAUTHORIZED' });
  return value;
}

/** A ledger service whose authorization is the property-scoped capability check. */
function ledgerFor(
  ctx: PropertyContext,
  db: FolioSqlClient,
  branchId: string,
  capability: HotelCapability,
  actor: string
) {
  return createFolioLedgerService(createPrismaFolioLedgerStore(db, actor), async () => {
    await currentProperty(ctx, branchId, capability);
  });
}

export function mapLedgerError(error: unknown): never {
  if (error instanceof TRPCError) throw error;
  if (error instanceof z.ZodError)
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid posting.' });
  if (hasSqlState(error, '23505')) {
    throw new TRPCError({ code: 'CONFLICT', message: 'That entry has already been reversed.' });
  }
  // The reversal guard and the folio-entry guard (a reversal of a reversal, a
  // second reversal racing the first, a closed folio or a currency mismatch).
  if (hasSqlState(error, '23514')) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'That entry can no longer be changed on this folio. Reload the folio and try again.',
    });
  }
  if (error instanceof Error && /unavailable/.test(error.message)) {
    throw new TRPCError({ code: 'NOT_FOUND', message: error.message });
  }
  if (error instanceof Error && error.message === 'Invalid tax rate.')
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Set a valid tax rate for this item in the extras catalog before charging it.',
    });
  if (error instanceof Error && /Invalid|too large/.test(error.message)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
  }
  throw error;
}

type IdempotencyDb = FolioSqlClient;
type ScopeKeys = { organizationId: string; branchId: string };

async function findPostingReplay(db: IdempotencyDb, scope: ScopeKeys, key: string) {
  const rows = await db.$queryRaw<{ requestHash: string; resultId: string | null }[]>(Prisma.sql`
    SELECT "requestHash", "resultId"
    FROM hotel_operation_idempotency_keys
    WHERE "organizationId" = ${scope.organizationId}
      AND "branchId" = ${scope.branchId}
      AND scope = ${FOLIO_POST_EXTRA_OPERATION}
      AND key = ${key}`);
  return rows[0] ?? null;
}

/** The entry a replayed posting returns, in the shape the first call returned. */
async function readPostedEntry(db: IdempotencyDb, scope: ScopeKeys, entryId: string) {
  const rows = await db.$queryRaw<Record<string, unknown>[]>(Prisma.sql`
    SELECT id, kind::text AS kind, "catalogItemId", description, quantity, "unitMinor",
      "netMinor", "taxMinor", "grossMinor", currency, "createdAt"
    FROM hotel_folio_entries
    WHERE "organizationId" = ${scope.organizationId}
      AND "branchId" = ${scope.branchId}
      AND id = ${entryId}`);
  return rows[0] ?? null;
}

async function savePostingReplay(
  db: IdempotencyDb,
  scope: ScopeKeys,
  key: string,
  requestHash: string,
  entryId: string
) {
  await db.$queryRaw(Prisma.sql`
    INSERT INTO hotel_operation_idempotency_keys
      (id, "organizationId", "branchId", scope, key, "requestHash", "resultType", "resultId")
    VALUES (${randomUUID()}, ${scope.organizationId}, ${scope.branchId}, ${FOLIO_POST_EXTRA_OPERATION},
      ${key}, ${requestHash}, 'HotelFolioEntry', ${entryId})
    RETURNING id`);
}

export const hotelFoliosRouter = router({
  attachExtra: folio
    .input(folioIdInput.extend({ catalogItemId: z.string().min(1) }))
    .mutation(({ ctx, input }) =>
      withLockedProperty(
        ctx,
        input.branchId,
        async (tx, p) => {
          const { organizationId, branchId } = p;
          const where = { organizationId, branchId };
          const config = applyHotelModeDefaults(p.mode, readHotelModeOverrides(p.modeOverrides));
          const f = await tx.db.hotelFolio.findFirst({
            where: {
              ...where,
              id: input.folioId,
              status: 'OPEN',
              reservation: { status: 'CHECKED_IN' },
            },
            select: {
              reservation: {
                select: {
                  adults: true,
                  children: true,
                  departureDate: true,
                  stayUnits: { where, select: { ratePlan: { select: { billingCycle: true } } } },
                },
              },
            },
          });
          const item = await tx.db.hotelExtra.findFirst({
            where: { ...where, id: input.catalogItemId, active: true, recurring: { not: 'NONE' } },
          });
          if (!config.recurringExtras || !f || !item)
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message:
                'Select a service and a checked-in guest at a property with recurring services.',
            });
          const rule = z
            .object({ taxBasisPoints: z.number().int().min(0).max(10000) })
            .safeParse(item.postingRule);
          const cycle = f.reservation.stayUnits[0]?.ratePlan.billingCycle;
          const startDate = new Date(businessDate(p));
          if (
            !rule.success ||
            startDate >= f.reservation.departureDate ||
            !cycle ||
            cycle === 'SLOT' ||
            (item.recurring === 'PER_PERIOD' && !['WEEKLY', 'MONTHLY'].includes(cycle))
          )
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: 'Check the service tax rate, departure and billing period.',
            });
          const guests =
            item.recurring === 'PER_PERSON' ? f.reservation.adults + f.reservation.children : 1;
          const price = derivePostingMoney(
            { unitMinor: item.priceMinor, taxBasisPoints: rule.data.taxBasisPoints },
            guests
          );
          if (price.grossMinor > 2147483647)
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'The scheduled charge exceeds the journal limit.',
            });
          const scope = { ...where, folioId: input.folioId, catalogItemId: item.id };
          const existing = await tx.db.hotelStayExtra.findFirst({ where: scope });
          if (existing) return { id: existing.id };
          const { id } = await tx.db.hotelStayExtra.create({
            data: {
              ...scope,
              description: item.name,
              recurrence: item.recurring,
              unitMinor: item.priceMinor,
              taxBasisPoints: rule.data.taxBasisPoints,
              startDate,
              createdById: actorId(ctx),
            },
          });
          recordHotelAudit(ctx, {
            entity: { type: 'HotelStayExtra', id },
            action: 'hotel.folio.attachExtra',
            operation: 'CREATE',
            metadata: { branchId },
          });
          return { id };
        },
        'hotel:folio'
      )
    ),
  stopExtra: folio
    .input(folioIdInput.extend({ id: z.string().min(1) }))
    .mutation(({ ctx, input }) =>
      withLockedProperty(
        ctx,
        input.branchId,
        async (tx, p) => {
          const { branchId, organizationId } = p;
          const result = await tx.db.hotelStayExtra.updateMany({
            where: {
              organizationId,
              branchId,
              id: input.id,
              folioId: input.folioId,
              stopDate: null,
              folio: { status: 'OPEN' },
            },
            data: { stopDate: new Date(businessDate(p)) },
          });
          if (!result.count)
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Reload the folio before changing this service.',
            });
          recordHotelAudit(ctx, {
            entity: { type: 'HotelStayExtra', id: input.id },
            action: 'hotel.folio.stopExtra',
            metadata: { branchId },
          });
        },
        'hotel:folio'
      )
    ),
  register: folio
    .input(hotelPropertySelectionInput.extend({ query: z.string().trim().max(100).optional() }))
    .query(async ({ ctx, input }) => {
      const p = await currentProperty(ctx, input.branchId, 'hotel:folio');
      const where = { organizationId: ctx.entitlements.organizationId, branchId: p.branchId };
      const rows = await ctx.db.hotelFolio.findMany({
        where: {
          ...where,
          ...(input.query
            ? { folioNumber: { contains: input.query, mode: 'insensitive' } }
            : { status: 'OPEN' }),
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: {
          reservationId: true,
          folioNumber: true,
          status: true,
          currency: true,
          entries: { where, select: { grossMinor: true, currency: true, reversesEntryId: true } },
          payments: { where, select: { amountMinor: true, currency: true, direction: true } },
        },
      });
      return rows.map(({ entries, payments, ...f }) => ({
        ...f,
        balanceMinor: calculateFolioBalance(f.currency, entries, payments),
      }));
    }),
  statement: folio
    .input(hotelPropertySelectionInput.extend({ reservationId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const p = await currentProperty(ctx, input.branchId, 'hotel:folio');
      const where = { organizationId: ctx.entitlements.organizationId, branchId: p.branchId };
      const f = await ctx.db.hotelFolio.findFirst({
        where: { ...where, reservationId: input.reservationId },
        include: {
          stayExtras: { where },
          entries: { where, orderBy: { createdAt: 'asc' } },
          payments: {
            where,
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              amountMinor: true,
              currency: true,
              direction: true,
              tender: true,
              refundsPaymentId: true,
            },
          },
          reservation: {
            select: {
              confirmationNumber: true,
              status: true,
              arrivalDate: true,
              departureDate: true,
              checkedInAt: true,
              checkedOutAt: true,
              slotStart: true,
              adults: true,
              children: true,
              stayUnits: {
                where,
                select: {
                  id: true,
                  nightlyRates: true,
                  totalMinor: true,
                  ratePlan: { select: { billingCycle: true } },
                },
              },
            },
          },
        },
      });
      if (!f) throw new TRPCError({ code: 'NOT_FOUND', message: 'Folio not found.' });
      const recurring = applyHotelModeDefaults(
        p.mode,
        readHotelModeOverrides(p.modeOverrides)
      ).recurringExtras;
      const extras = await ctx.db.hotelExtra.findMany({
        where: { ...where, active: true, ...(!recurring ? { recurring: 'NONE' as const } : {}) },
        select: { id: true, name: true, priceMinor: true, recurring: true },
        orderBy: { name: 'asc' },
      });
      const day = businessDate(p);
      const pending =
        f.reservation.status === 'CHECKED_IN'
          ? pendingStayCharges(
              f.reservation,
              f,
              checkoutChargeCutoff(day, f.reservation.arrivalDate)
            )
          : [];
      const { confirmationNumber, status, arrivalDate, departureDate, slotStart, stayUnits } =
        f.reservation;
      return {
        property: p.name,
        day,
        dates: folioDates(f, p.timezone),
        folio: {
          ...f,
          reservation: {
            confirmationNumber,
            status,
            arrivalDate,
            departureDate,
            slotStart,
            stayUnits: stayUnits.map(({ id, nightlyRates, totalMinor }) => ({
              id,
              nightlyRates,
              totalMinor,
            })),
          },
        },
        balanceMinor: calculateFolioBalance(f.currency, f.entries, f.payments),
        extras,
        pending,
      };
    }),
  postNights: folio
    .input(hotelPropertySelectionInput.extend({ reservationId: z.string().min(1) }))
    .mutation(({ ctx, input }) =>
      withLockedProperty(
        ctx,
        input.branchId,
        async (tx, p) => {
          const scope = {
            organizationId: ctx.entitlements.organizationId,
            branchId: p.branchId,
            actorId: actorId(ctx),
          };
          await currentProperty(tx, input.branchId, 'hotel:front-desk');
          const stay = await tx.db.hotelReservation.findFirstOrThrow({
            where: {
              organizationId: scope.organizationId,
              branchId: p.branchId,
              id: input.reservationId,
              status: 'CHECKED_IN',
            },
            select: { arrivalDate: true },
          });
          const day = businessDate(p);
          await postDueCharges(
            tx.db,
            scope,
            input.reservationId,
            checkoutChargeCutoff(day, stay.arrivalDate)
          );
          recordHotelAudit(ctx, {
            entity: { type: 'HotelReservation', id: input.reservationId },
            action: 'hotel.folio.postNights',
            metadata: { branchId: p.branchId, day },
          });
        },
        'hotel:folio'
      )
    ),
  get: folio.input(folioIdInput).query(async ({ ctx, input }) => {
    const actor = actorId(ctx);
    const scope = { organizationId: ctx.entitlements.organizationId, branchId: input.branchId };
    const ledger = ledgerFor(ctx, ctx.db, input.branchId, 'hotel:folio', actor);
    const header = await ledger.get(scope, input.folioId);
    if (!header) throw new TRPCError({ code: 'NOT_FOUND', message: 'Folio not found.' });
    const entries = await ledger.entries(scope, input.folioId);
    const payments = await ctx.db.$queryRaw<
      {
        id: string;
        direction: 'COLLECTION' | 'REFUND';
        amountMinor: bigint;
        currency: string;
        refundsPaymentId: string | null;
        createdAt: Date;
      }[]
    >(Prisma.sql`
      SELECT id, direction::text AS direction, "amountMinor", currency, "refundsPaymentId", "createdAt"
      FROM hotel_folio_payments
      WHERE "organizationId" = ${scope.organizationId}
        AND "branchId" = ${scope.branchId}
        AND "folioId" = ${input.folioId}
      ORDER BY "createdAt", id`);
    const balanceMinor = calculateFolioBalance(
      String(header.currency),
      entries.map((entry) => ({
        grossMinor: entry.grossMinor as bigint,
        currency: String(entry.currency),
        reversesEntryId: (entry.reversesEntryId as string | null) ?? null,
      })),
      payments
    );
    return { folio: header, entries, payments, balanceMinor };
  }),

  /**
   * The server prices the charge from the property's catalog; no money is
   * accepted. The key lookup, the posting and the key's record all run under
   * the property lock, so two submissions of one key cannot both post.
   */
  postExtra: folio.input(folioPostExtraInput).mutation(({ ctx, input }) => {
    const actor = actorId(ctx);
    return withLockedProperty(
      ctx,
      input.branchId,
      async (tx, property) => {
        const scope = {
          organizationId: tx.entitlements.organizationId,
          branchId: property.branchId,
        };
        const posting = {
          folioId: input.folioId,
          catalogItemId: input.catalogItemId,
          quantity: input.quantity,
          ...(input.reason ? { reason: input.reason } : {}),
        };
        const requestHash = reservationRequestHash({ branchId: property.branchId, ...posting });
        const replay = await findPostingReplay(tx.db, scope, input.idempotencyKey);
        if (replay) {
          if (replay.requestHash !== requestHash || !replay.resultId) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'That idempotency key was already used for a different posting.',
            });
          }
          const previous = await readPostedEntry(tx.db, scope, replay.resultId);
          if (!previous)
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Folio entry not found.' });
          return previous;
        }
        const entry = await ledgerFor(tx, tx.db, property.branchId, 'hotel:folio', actor)
          .post(scope, posting)
          .catch(mapLedgerError);
        await journalCharge(tx.db, { ...scope, actorId: actor }, String(entry.id));
        await savePostingReplay(tx.db, scope, input.idempotencyKey, requestHash, String(entry.id));
        recordHotelAudit(ctx, {
          entity: { type: 'HotelFolioEntry', id: String(entry.id) },
          action: 'hotel.folio.postExtra',
          operation: 'CREATE',
          after: {
            folioId: input.folioId,
            catalogItemId: input.catalogItemId,
            quantity: input.quantity,
            grossMinor: String(entry.grossMinor),
          },
          metadata: { branchId: property.branchId },
        });
        return entry;
      },
      'hotel:folio'
    );
  }),

  /** A correction is a positive copy naming the original; an entry is reversed once. */
  reverse: adjust.input(folioReverseInput).mutation(({ ctx, input }) => {
    const actor = actorId(ctx);
    return withLockedProperty(
      ctx,
      input.branchId,
      async (tx, property) => {
        const scope = {
          organizationId: tx.entitlements.organizationId,
          branchId: property.branchId,
        };
        const entry = await ledgerFor(tx, tx.db, property.branchId, 'hotel:folio-adjust', actor)
          .reverse(scope, input.entryId, input.reason)
          .catch(mapLedgerError);
        await journalCharge(tx.db, { ...scope, actorId: actor }, String(entry.id));
        recordHotelAudit(ctx, {
          entity: { type: 'HotelFolioEntry', id: String(entry.id) },
          action: 'hotel.folio.reverse',
          operation: 'CREATE',
          after: { reversesEntryId: input.entryId, reason: input.reason },
          metadata: { branchId: property.branchId },
        });
        return entry;
      },
      'hotel:folio-adjust'
    );
  }),
});
