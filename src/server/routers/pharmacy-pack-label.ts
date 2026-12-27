import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  configuredPackLabelOcrAdapterName,
  PackLabelOcrError,
  parsePrintedPrice,
  proposePackLabelFields,
  resolvePackLabelOcrAdapter,
  type PackLabelOcrAdapter,
  type PackLabelProposal,
} from '@/lib/pharmacy/pack-label-ocr';
import { NOT_READ, packPhotoInput, preparePackPhoto } from '../pharmacy-pack-photo';
import { currentPackPrice } from '@/lib/pharmacy/pricing';
import { actorCanProcure } from '@/lib/pharmacy/procurement-access';
import { annotateAudit } from '../audit';
import { requireAdmittedBranch } from '../pharmacy-access';
import { auditedProtectedProcedure, publicProcedure, router } from '../trpc';

/**
 * DEV-752: read batch and expiry off ONE photographed medicine pack while
 * receiving against a purchase-order line. DEV-770 adds the printed retail
 * price (MRP), compared with the pack's current MRP on record. The result is a
 * PROPOSAL the receiver edits and confirms into the existing capture fields;
 * nothing here drafts a goods receipt, touches stock, prices or the medicine
 * register: the current price is only read.
 *
 * Medicine, pack and conversion come from the purchase-order line the receiver
 * chose, never from the photo. The photo is validated, stripped of metadata,
 * sent to the configured reader and then dropped: it is never stored and never
 * written to the audit log (only its hash and size are).
 */

export {
  PACK_LABEL_READS_PER_MINUTE,
  PACK_LABEL_TENANT_READS_PER_MINUTE,
} from '../pharmacy-pack-photo';

export const packLabelReadInput = z
  .object({
    branchId: z.string().trim().min(1).max(200),
    purchaseOrderId: z.string().trim().min(1).max(200),
    purchaseOrderLineId: z.string().trim().min(1).max(200),
    photo: packPhotoInput,
  })
  .strict();

/** Test seam: the adapter a read uses. Production resolves it from the environment. */
export const packLabelAdapterSeam: {
  resolve: () => PackLabelOcrAdapter | null;
} = {
  resolve() {
    const name = configuredPackLabelOcrAdapterName();
    return name ? resolvePackLabelOcrAdapter(name) : null;
  },
};

// The photo must never reach an audit row, including denied or malformed
// requests, so input capture is switched off before authentication runs.
const packPhotoProcedure = publicProcedure
  .use(({ ctx, next }) => {
    ctx.audit.detail.skipInput = true;
    return next();
  })
  .concat(auditedProtectedProcedure);

export const pharmacyPackLabelRouter = router({
  read: packPhotoProcedure
    .input(packLabelReadInput)
    .mutation(async ({ ctx, input }): Promise<PackLabelProposal> => {
      const organizationId = ctx.entitlements.organizationId;
      const actorId = ctx.session.user.id;
      if (!organizationId || !(await actorCanProcure(ctx.db, actorId))) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You do not have permission for this action.',
        });
      }

      await requireAdmittedBranch(ctx, input.branchId);

      // The line is the authority for what is being received. It must be on an
      // order of this tenant that is out for delivery to this branch.
      const line = await ctx.db.pharmacyPurchaseOrderLine.findFirst({
        where: {
          id: input.purchaseOrderLineId,
          purchaseOrderId: input.purchaseOrderId,
          organizationId,
        },
        select: {
          id: true,
          medicineId: true,
          packLevelId: true,
          purchaseOrder: { select: { branchId: true, status: true } },
        },
      });
      const order = line?.purchaseOrder;
      if (
        !line ||
        !order ||
        (order.branchId !== null && order.branchId !== input.branchId) ||
        (order.status !== 'SENT' && order.status !== 'RECEIVING')
      ) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'That order line is not open for receiving at this branch. Reload the page.',
        });
      }
      const branch = await ctx.db.pharmacyBranch.findFirst({
        where: { id: input.branchId, organizationId, active: true },
        select: { id: true },
      });
      if (!branch) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'That branch is not available.' });
      }

      const adapter = packLabelAdapterSeam.resolve();
      if (!adapter) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message:
            'Reading pack photos is not enabled for this workspace. Enter the batch and expiry by hand.',
        });
      }

      const { bytes, content } = await preparePackPhoto({ organizationId, actorId }, input.photo);
      const photoSha256 = createHash('sha256').update(bytes).digest('hex');

      let extraction: Awaited<ReturnType<PackLabelOcrAdapter['extract']>>;
      try {
        extraction = await adapter.extract({ content, mimeType: 'image/jpeg', organizationId });
      } catch (error) {
        const reason = error instanceof PackLabelOcrError ? error.reason : 'UNKNOWN';
        // Reason and adapter only: provider text can echo label content.
        console.error('[pharmacyPackLabel.read] reader failed', { adapter: adapter.name, reason });
        annotateAudit(ctx, {
          category: 'pharmacy.receiving',
          action: 'pack_label.read_failed',
          targetType: 'PharmacyPurchaseOrderLine',
          targetId: line.id,
          metadata: {
            branchId: input.branchId,
            purchaseOrderId: input.purchaseOrderId,
            photoSha256,
            photoBytes: bytes.length,
            adapter: adapter.name,
            reason,
          },
        });
        // Provider detail stays server-side; the bench gets an operator sentence.
        throw new TRPCError({
          code:
            error instanceof PackLabelOcrError && error.reason === 'ADAPTER_UNAVAILABLE'
              ? 'PRECONDITION_FAILED'
              : 'BAD_GATEWAY',
          message: NOT_READ,
          cause: error,
        });
      }

      // The comparison price comes from the pack's record, never the photo: the
      // branch's own price first, else the organization's. Read only when a
      // single printed price was read, so there is something to compare.
      let currentMrpMinor: number | null = null;
      if (parsePrintedPrice(extraction.price.value).kind === 'read') {
        const current =
          (await currentPackPrice(
            ctx.db,
            organizationId,
            line.packLevelId,
            new Date(),
            input.branchId
          )) ?? (await currentPackPrice(ctx.db, organizationId, line.packLevelId));
        currentMrpMinor = current?.mrpMinor ?? null;
      }
      const proposal: PackLabelProposal = proposePackLabelFields(extraction, { currentMrpMinor });

      annotateAudit(ctx, {
        category: 'pharmacy.receiving',
        action: 'pack_label.read',
        description: 'Pack photo read as a receiving suggestion. Nothing was posted.',
        targetType: 'PharmacyPurchaseOrderLine',
        targetId: line.id,
        metadata: {
          branchId: input.branchId,
          purchaseOrderId: input.purchaseOrderId,
          medicineId: line.medicineId,
          packLevelId: line.packLevelId,
          photoSha256,
          photoBytes: bytes.length,
          adapter: proposal.adapter,
          adapterVersion: proposal.adapterVersion,
          suggestedBatch: proposal.batch.value,
          suggestedExpiry: proposal.expiry.printed,
          expiryKind: proposal.expiry.kind,
          priceKind: proposal.price.kind,
          suggestedMrpMinor: proposal.price.kind === 'read' ? proposal.price.amountMinor : null,
          currentMrpMinor: proposal.currentMrpMinor,
          warnings: proposal.warnings.map((warning) => warning.code),
        },
      });
      return proposal;
    }),
});
