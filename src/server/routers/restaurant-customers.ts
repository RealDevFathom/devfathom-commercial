import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import {
  CustomerError,
  appendCustomerConsent,
  appendCustomerInteraction,
  assignCustomerTag,
  attachCustomerToOrder,
  correctCustomer,
  createCustomer,
  createCustomerTag,
  getCustomer,
  listCustomerTags,
  listCustomers,
  unassignCustomerTag,
} from '@/lib/restaurant/customers';
import { anonymizeCustomer, exportCustomerData } from '@/lib/restaurant/customer-privacy';
import { resolveRestaurantReadBranchIds } from '@/server/restaurant-actor';
import { annotateAudit } from '../audit';
import { capabilityProcedure, publicProcedure, router } from '../trpc';

const id = z.string().trim().min(1).max(200);
const phone = z.string().regex(/^\+[1-9]\d{7,14}$/);
const email = z
  .string()
  .trim()
  .max(320)
  .pipe(z.email())
  .transform((value) => value.toLowerCase());
const identifier = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('EMAIL'),
      value: email,
      verifiedAt: z.date().nullable().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('PHONE'),
      value: phone,
      verifiedAt: z.date().nullable().optional(),
    })
    .strict(),
]);
const identifierCorrection = z.discriminatedUnion('kind', [
  z
    .object({
      id: id.optional(),
      kind: z.literal('EMAIL'),
      value: email,
      verifiedAt: z.date().nullable().optional(),
    })
    .strict(),
  z
    .object({
      id: id.optional(),
      kind: z.literal('PHONE'),
      value: phone,
      verifiedAt: z.date().nullable().optional(),
    })
    .strict(),
]);
const profile = {
  displayName: z.string().trim().min(1).max(200).nullable().optional(),
  givenName: z.string().trim().min(1).max(100).nullable().optional(),
  familyName: z.string().trim().min(1).max(100).nullable().optional(),
  birthDate: z.date().nullable().optional(),
  notes: z.string().max(5_000).nullable().optional(),
};
const pair = z.object({ customerId: id, tagId: id }).strict();

function customerSensitiveProcedure(action: Parameters<typeof capabilityProcedure>[0]) {
  return publicProcedure
    .use(({ ctx, next }) => {
      annotateAudit(ctx, { skipInput: true });
      return next();
    })
    .concat(capabilityProcedure(action));
}

const readProcedure = customerSensitiveProcedure('customers:read');
const manageProcedure = customerSensitiveProcedure('customers:manage');
const configureProcedure = customerSensitiveProcedure('restaurant:configure');

function mapCustomerError(error: unknown): never {
  if (!(error instanceof CustomerError)) throw error;
  const code =
    error.reason === 'NOT_FOUND'
      ? 'NOT_FOUND'
      : error.reason === 'INVALID_IDENTIFIER'
        ? 'BAD_REQUEST'
        : 'CONFLICT';
  throw new TRPCError({ code, message: error.message, cause: error });
}

export const restaurantCustomersRouter = router({
  list: readProcedure
    .input(
      z
        .object({
          query: z.string().trim().min(1).max(200).optional(),
          tagId: id.optional(),
          tagIds: z.array(id).max(50).optional(),
          limit: z.number().int().min(1).max(100).optional(),
          cursor: id.optional(),
        })
        .strict()
    )
    .query(async ({ ctx, input }) => {
      try {
        return await listCustomers(ctx.db, {
          ...input,
          branchIds: await resolveRestaurantReadBranchIds(ctx, 'customer-records'),
        });
      } catch (error) {
        mapCustomerError(error);
      }
    }),

  detail: readProcedure
    .input(z.object({ customerId: id }).strict())
    .query(async ({ ctx, input }) => {
      try {
        return await getCustomer(
          ctx.db,
          input.customerId,
          await resolveRestaurantReadBranchIds(ctx, 'customer-records')
        );
      } catch (error) {
        mapCustomerError(error);
      }
    }),

  create: manageProcedure
    .input(
      z
        .object({
          ...profile,
          branchId: id.optional(),
          identifiers: z.array(identifier).max(20).optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const branchIds = await resolveRestaurantReadBranchIds(ctx);
        let branchId = input.branchId ?? (branchIds.length === 1 ? branchIds[0] : undefined);
        if (!branchId) {
          const staff = await ctx.db.restaurantStaffProfile.findFirst({
            where: {
              userId: ctx.session.user.id,
              status: 'ACTIVE',
              primaryBranchId: { in: branchIds },
            },
            select: { primaryBranchId: true },
          });
          branchId = staff?.primaryBranchId ?? undefined;
        }
        if (!branchId)
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Choose a restaurant branch for this customer.',
          });
        if (!branchIds.includes(branchId))
          throw new CustomerError('Branch does not exist.', 'NOT_FOUND');
        return await createCustomer(ctx.db, { ...input, branchId });
      } catch (error) {
        mapCustomerError(error);
      }
    }),

  correct: manageProcedure
    .input(
      z
        .object({
          customerId: id,
          ...profile,
          identifiers: z.array(identifierCorrection).max(20).optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await correctCustomer(ctx.db, input, await resolveRestaurantReadBranchIds(ctx));
      } catch (error) {
        mapCustomerError(error);
      }
    }),

  attachToOrder: manageProcedure
    .input(z.object({ customerId: id, orderId: id }).strict())
    .mutation(async ({ ctx, input }) => {
      try {
        return await attachCustomerToOrder(ctx.db, {
          ...input,
          branchIds: await resolveRestaurantReadBranchIds(ctx),
        });
      } catch (error) {
        mapCustomerError(error);
      }
    }),

  appendInteraction: manageProcedure
    .input(
      z
        .object({
          customerId: id,
          branchId: id,
          orderId: id.nullable().optional(),
          type: z.string().trim().min(1).max(100),
          idempotencyKey: z.string().trim().min(1).max(200),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await appendCustomerInteraction(
          ctx.db,
          input,
          await resolveRestaurantReadBranchIds(ctx)
        );
      } catch (error) {
        mapCustomerError(error);
      }
    }),

  appendConsent: manageProcedure
    .input(
      z
        .object({
          customerId: id,
          channel: z.enum(['EMAIL', 'SMS', 'PHONE', 'WHATSAPP', 'PUSH']),
          granted: z.boolean(),
          source: z.string().trim().min(1).max(100),
          policyVersion: z.string().trim().min(1).max(100),
          idempotencyKey: z.string().trim().min(1).max(200),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await appendCustomerConsent(
          ctx.db,
          {
            ...input,
            actorId: ctx.session.user.id,
          },
          await resolveRestaurantReadBranchIds(ctx)
        );
      } catch (error) {
        mapCustomerError(error);
      }
    }),

  createTag: manageProcedure
    .input(
      z
        .object({
          name: z.string().trim().min(1).max(100),
          color: z.string().trim().min(1).max(32).nullable().optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await createCustomerTag(ctx.db, input);
      } catch (error) {
        mapCustomerError(error);
      }
    }),

  listTags: readProcedure.input(z.object({}).strict()).query(async ({ ctx }) => {
    try {
      return await listCustomerTags(ctx.db);
    } catch (error) {
      mapCustomerError(error);
    }
  }),

  assignTag: manageProcedure.input(pair).mutation(async ({ ctx, input }) => {
    try {
      return await assignCustomerTag(ctx.db, input, await resolveRestaurantReadBranchIds(ctx));
    } catch (error) {
      mapCustomerError(error);
    }
  }),

  unassignTag: manageProcedure.input(pair).mutation(async ({ ctx, input }) => {
    try {
      return await unassignCustomerTag(ctx.db, input, await resolveRestaurantReadBranchIds(ctx));
    } catch (error) {
      mapCustomerError(error);
    }
  }),

  export: manageProcedure
    .input(z.object({ customerId: id }).strict())
    .mutation(async ({ ctx, input }) => {
      annotateAudit(ctx, {
        action: 'restaurantCustomers.export',
        targetType: 'RestaurantCustomer',
        targetId: input.customerId,
        skipInput: true,
      });
      try {
        return await exportCustomerData(
          ctx.db,
          input.customerId,
          await resolveRestaurantReadBranchIds(ctx, 'customer-records')
        );
      } catch (error) {
        mapCustomerError(error);
      }
    }),

  anonymize: configureProcedure
    .input(z.object({ customerId: id }).strict())
    .mutation(async ({ ctx, input }) => {
      annotateAudit(ctx, {
        action: 'restaurantCustomers.anonymize',
        targetType: 'RestaurantCustomer',
        targetId: input.customerId,
        skipInput: true,
      });
      try {
        return await anonymizeCustomer(ctx.db, { customerId: input.customerId });
      } catch (error) {
        mapCustomerError(error);
      }
    }),
});
