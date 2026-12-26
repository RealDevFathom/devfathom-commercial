import 'server-only';

import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { recordAudit } from '@/server/audit';
import { PharmacyCustomerOrderError } from '../../customer-ordering';
import {
  discardPrescriptionFile,
  persistPrescriptionFile,
  prescriptionUploadSchema,
} from '../../prescription-files';
import { readStoreSession } from '../identity';
import { lockShop, quoteShopOrder, type CheckoutInput, type ShopScope } from './quote';

const receiptFields = {
  id: true,
  status: true,
  fulfillment: true,
  totalMinor: true,
  createdAt: true,
  prescriptionNeeded: true,
  fulfillmentStatus: true,
} as const;

function receipt<T extends { status: string; fulfillmentStatus: string | null }>(row: T) {
  const { fulfillmentStatus, ...rest } = row;
  return { ...rest, status: fulfillmentStatus ?? row.status };
}

export async function recentOrders(db: ScopedDb, scope: ShopScope, customerId: string) {
  const orders = await db.pharmacyShopOrder.findMany({
    where: { organizationId: scope.organizationId, branchId: scope.branchId, customerId },
    select: receiptFields,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 20,
  });
  return orders.map(receipt);
}

type Submission = {
  organizationId: string;
  token: string;
  customerId: string;
  ip: string;
  input: CheckoutInput;
  photo?: { contentType: string; bytes: Buffer };
};

/** One submission is one immutable quote. Only staff acceptance creates an
 * inventory reservation. Serialize retries before writing any private file. */
export async function submitOrder({
  organizationId,
  token,
  customerId,
  ip,
  input,
  photo,
}: Submission) {
  const { branchId, shopKey, clientRequestKey, revision, fulfillment } = input;
  const scope = { organizationId, branchId };
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([input, photo?.contentType]))
    .update(photo?.bytes ?? '')
    .digest('hex');
  let file: string | undefined;
  let readyToCommit = false;
  try {
    return await withTenantDb(organizationId, async (db) => {
      await lockShop(db, scope, shopKey);
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'shop:' + organizationId + ':' + customerId + ':' + clientRequestKey},0))`;
      // Re-read after a slow upload or a lock wait. No supplied customer or
      // patient identifier is accepted from the browser.
      const session = await readStoreSession(db, scope, token);
      if (!session || session.customerId !== customerId) return null;
      const previous = await db.pharmacyShopOrder.findFirst({
        where: { organizationId, branchId, customerId, clientRequestKey },
        select: { ...receiptFields, requestFingerprint: true },
      });
      if (previous) {
        const { requestFingerprint, ...row } = previous;
        if (requestFingerprint !== fingerprint)
          throw new PharmacyCustomerOrderError('REQUEST_KEY_CONFLICT');
        return receipt(row);
      }
      const quote = await quoteShopOrder(db, scope, input);
      if (quote.prescriptionNeeded !== !!photo)
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Check the prescription for this basket.',
        });
      if (photo) {
        const customer = await db.pharmacyCustomer.findFirst({
          where: { organizationId, id: customerId, active: true },
          select: { patientId: true },
        });
        if (!customer) return null;
        const upload = prescriptionUploadSchema.parse({
          patientId: customer.patientId,
          contentType: photo.contentType,
          dataBase64: photo.bytes.toString('base64'),
        });
        const stored = await persistPrescriptionFile(organizationId, `shop:${customerId}`, upload);
        file = stored.sourceFileRef;
      }
      const row = await db.pharmacyShopOrder.create({
        data: {
          ...scope,
          customerId,
          revision,
          clientRequestKey,
          requestFingerprint: fingerprint,
          fulfillment,
          ...quote,
          ...(input.fulfillment === 'DELIVER'
            ? {
                addressLine: input.addressLine,
                city: input.city,
                deliveryInstructions: input.deliveryInstructions,
              }
            : {}),
          prescriptionFileRef: file ?? null,
        },
        select: receiptFields,
      });
      await recordAudit(
        {
          organizationId,
          actorType: 'ANONYMOUS',
          actorName: `shop-customer:${customerId}`,
          source: 'REST_API',
          category: 'PHARMACY',
          operation: 'CREATE',
          action: 'pharmacyShop.submitOrder',
          description: 'Customer submitted a shop order for review',
          targetType: 'PharmacyShopOrder',
          targetId: row.id,
          httpMethod: 'POST',
          path: '/api/pharmacy/shop/checkout',
          ip,
          metadata: { branchId, customerId, fulfillment },
        },
        db
      );
      readyToCommit = true;
      return receipt(row);
    });
  } catch (error) {
    // If commit acknowledgement was lost, never erase a file the pharmacy may now need.
    if (file && !readyToCommit)
      await discardPrescriptionFile(organizationId, file).catch(() => {
        console.error('Unable to clean up an unlinked shop prescription.');
      });
    throw error;
  }
}
