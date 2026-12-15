import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { adminProcedure, router, type TRPCContext } from '../trpc';
import { annotateAudit } from '../audit';
import {
  OWNER_IMPORT_LOCATION_KINDS,
  ownerImportInput,
  ownerUploadInput,
  suggestImportMapping,
} from '@/lib/pharmacy/migration/owner-import-input';
import { OwnerImportError, parseOwnerUpload } from '@/lib/pharmacy/migration/owner-import-upload';
import { commitOwnerImport, previewOwnerImport } from '@/lib/pharmacy/migration/owner-import';
import { admittedBranchIdsFor, requireAdmittedBranch } from '../pharmacy-access';

function actor(ctx: TRPCContext) {
  const organizationId = ctx.entitlements.organizationId;
  if (
    ctx.session?.user.organizationId !== organizationId ||
    (ctx.organization && ctx.organization.id !== organizationId)
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace scope mismatch.' });
  }
  annotateAudit(ctx, { skipInput: true });
  return { organizationId, actorId: ctx.session.user.id };
}

async function readable<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof OwnerImportError)
      throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
    const name = error instanceof Error ? error.name : '';
    const code = (error as { code?: unknown } | null)?.code;
    // Refusals from the shared opening-stock/finance code, or a uniqueness or
    // serialization race the database arbitrated: the transaction rolled back.
    if (
      name === 'PharmacyOpeningError' ||
      name === 'PharmacyFinanceError' ||
      name === 'FinancePostingError'
    ) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Nothing was posted: opening stock was refused (${(error as Error).message}). Run the dry run again and review the rows.`,
        cause: error,
      });
    }
    if (name === 'PrismaClientKnownRequestError' && (code === 'P2002' || code === 'P2034')) {
      throw new TRPCError({
        code: 'CONFLICT',
        message:
          'Nothing was posted: inventory changed or a source reference is already in use. Run the dry run again and review the rows.',
        cause: error,
      });
    }
    throw error;
  }
}

export const pharmacyOwnerImportRouter = router({
  options: adminProcedure.query(async ({ ctx }) => {
    const { organizationId } = actor(ctx);
    // P05a: only the branches this person may import into (owner, or assigned).
    const admitted = await admittedBranchIdsFor(ctx);
    const branches = await ctx.db.pharmacyBranch.findMany({
      where: { organizationId, active: true, id: { in: [...admitted] } },
      select: { id: true, name: true, defaultStockLocationId: true },
      orderBy: { name: 'asc' },
    });
    const locations = await ctx.db.pharmacyStockLocation.findMany({
      where: {
        organizationId,
        active: true,
        branchId: { in: branches.map((branch) => branch.id) },
        kind: { in: [...OWNER_IMPORT_LOCATION_KINDS] },
      },
      select: { id: true, branchId: true, name: true },
      orderBy: { name: 'asc' },
    });
    // Never expose an inactive or ineligible location through the branch default.
    const byBranch = new Map(branches.map((branch) => [branch.id, branch.defaultStockLocationId]));
    return {
      branches: branches.map(({ id, name }) => ({ id, name })),
      locations: locations.map((location) => ({
        ...location,
        ...(byBranch.get(location.branchId) === location.id ? { isDefault: true } : {}),
      })),
    };
  }),
  upload: adminProcedure.input(ownerUploadInput).mutation(({ ctx, input }) =>
    readable(async () => {
      actor(ctx);
      const table = await parseOwnerUpload(input.fileName, Buffer.from(input.content, 'base64'));
      return {
        headers: [...table.headers],
        sample: table.rows.slice(0, 3).map((row) => [...row]),
        rowCount: table.rows.length,
        mapping: suggestImportMapping(table.headers),
      };
    })
  ),
  preview: adminProcedure.input(ownerImportInput).mutation(({ ctx, input }) =>
    readable(async () => {
      const scope = { ...actor(ctx), branchId: input.branchId };
      await requireAdmittedBranch(ctx, input.branchId);
      const preview = await previewOwnerImport(ctx.db, scope, input);
      annotateAudit(ctx, {
        metadata: {
          sourceHash: preview.sourceHash,
          fileName: input.fileName,
          branchId: input.branchId,
          mapping: input.mapping,
          canCommit: preview.canCommit,
        },
      });
      return preview;
    })
  ),
  commit: adminProcedure
    .input(
      ownerImportInput
        .extend({ previewHash: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.literal(true) })
        .strict()
    )
    .mutation(({ ctx, input }) =>
      readable(async () => {
        const scope = { ...actor(ctx), branchId: input.branchId };
        await requireAdmittedBranch(ctx, input.branchId);
        const { recallHolds, ...result } = await commitOwnerImport(ctx.db, scope, input);
        annotateAudit(ctx, {
          targetType: 'PharmacyOpeningSession',
          targetId: result.sessionId,
          description: 'Owner opening-stock import',
          result,
          metadata: {
            fileName: input.fileName,
            branchId: input.branchId,
            stockLocationId: input.stockLocationId,
            mapping: input.mapping,
            previewHash: input.previewHash,
          },
        });
        // Keep the ordinary receipt unchanged when the import placed no recall holds.
        return { ...result, ...(recallHolds?.length ? { recallHolds } : {}) };
      })
    ),
});
