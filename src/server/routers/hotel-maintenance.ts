import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { recordHotelAudit } from '@/lib/hotel/audit';
import {
  currentProperty,
  withLockedProperty,
  type PropertyContext,
} from '../hotel-property-context';
import { hotelPropertySelectionInput } from '../hotel-property-scope';
import { capabilityProcedure, router } from '../trpc';

const maintenance = capabilityProcedure('hotel:maintenance');
async function workScope(ctx: PropertyContext, branchId: string) {
  const scope = { organizationId: ctx.entitlements.organizationId, branchId };
  const actorId = ctx.session!.user.id;
  const assignment = await ctx.db.hotelPropertyAssignment.findFirstOrThrow({
    where: { ...scope, userId: actorId, active: true },
    select: { role: { select: { key: true } } },
  });
  const manager = ['owner', 'general-manager', 'maintenance-manager'].includes(assignment.role.key);
  return { scope, actorId, manager };
}
export const hotelMaintenanceRouter = router({
  list: maintenance.input(hotelPropertySelectionInput).query(async ({ ctx, input }) => {
    await currentProperty(ctx, input.branchId, 'hotel:maintenance');
    const { scope, actorId, manager } = await workScope(ctx, input.branchId);
    const orders = await ctx.db.hotelServiceOrder.findMany({
      where: { ...scope, ...(!manager ? { assignedToId: actorId } : {}) },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 200,
    });
    const staff = manager
      ? await ctx.db.hotelPropertyAssignment.findMany({
          where: {
            ...scope,
            active: true,
            role: { key: { in: ['maintenance-manager', 'maintenance-technician'] } },
            user: { status: 'ACTIVE' },
          },
          select: { user: { select: { id: true, name: true } } },
        })
      : [];
    const rooms = await ctx.db.hotelRoom.findMany({
      where: {
        ...scope,
        active: true,
        ...(!manager ? { id: { in: orders.flatMap((r) => (r.roomId ? [r.roomId] : [])) } } : {}),
      },
      select: { id: true, number: true },
      orderBy: { number: 'asc' },
    });
    return { orders, staff, rooms, manager };
  }),
  create: maintenance
    .input(
      hotelPropertySelectionInput.extend({
        title: z.string().trim().min(1).max(160),
        roomId: z.string().min(1).optional(),
        assignedToId: z.string().min(1).optional(),
        category: z.enum(['REPAIR', 'LOST_FOUND']),
      })
    )
    .mutation(({ ctx, input }) =>
      withLockedProperty(
        ctx,
        input.branchId,
        async (tx, p) => {
          const { scope, actorId, manager } = await workScope(tx, p.branchId);
          if (!manager) throw new TRPCError({ code: 'FORBIDDEN' });
          if (
            input.assignedToId &&
            !(await tx.db.hotelPropertyAssignment.findFirst({
              where: {
                ...scope,
                userId: input.assignedToId,
                role: { key: { in: ['maintenance-manager', 'maintenance-technician'] } },
                active: true,
                user: { status: 'ACTIVE' },
              },
            }))
          )
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Select an assigned technician.' });
          if (
            input.roomId &&
            !(await tx.db.hotelRoom.findFirst({
              where: { ...scope, id: input.roomId, active: true },
            }))
          )
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Select an active room.' });
          const { id } = await tx.db.hotelServiceOrder.create({
            data: {
              ...scope,
              title: input.title,
              category: input.category,
              roomId: input.roomId,
              assignedToId: input.assignedToId ?? actorId,
              createdById: actorId,
            },
          });
          recordHotelAudit(ctx, {
            entity: { type: 'HotelServiceOrder', id },
            operation: 'CREATE',
            action: 'hotel.service.create',
            metadata: { branchId: p.branchId, category: input.category },
          });
          return { id };
        },
        'hotel:maintenance'
      )
    ),
  progress: maintenance
    .input(
      hotelPropertySelectionInput.extend({
        id: z.string().min(1),
        resolution: z.string().trim().min(3).max(500).optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      withLockedProperty(
        ctx,
        input.branchId,
        async (tx, p) => {
          const { scope, actorId, manager } = await workScope(tx, p.branchId);
          const status = input.resolution ? 'RESOLVED' : 'IN_PROGRESS';
          const changed = await tx.db.hotelServiceOrder.updateMany({
            where: {
              ...scope,
              id: input.id,
              status: input.resolution ? 'IN_PROGRESS' : 'OPEN',
              ...(!manager ? { assignedToId: actorId } : {}),
            },
            data: { status, resolution: input.resolution },
          });
          if (!changed.count)
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Reload the task before updating it.',
            });
          recordHotelAudit(ctx, {
            entity: { type: 'HotelServiceOrder', id: input.id },
            action: 'hotel.service.progress',
            metadata: { branchId: p.branchId, status },
          });
        },
        'hotel:maintenance'
      )
    ),
});
