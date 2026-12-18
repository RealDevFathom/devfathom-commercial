import 'server-only';
import sharp from 'sharp';
import { can, subjectFromSession } from '@/lib/abac';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { claimUploadReference, registerUpload } from '@/lib/uploads/registry';
import { recordAudit, categoryForPath } from '@/server/audit';
import { branchReach } from './branch-admission';
import { canAccessPharmacyFinance } from './finance-access';
import { MANUAL_CARD_PROVIDER } from './manual-payments';
import { assertSingleFrameImage } from './prescription-files';
import { requirePharmacyDayOpen } from './settlement';

export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export async function encodePaymentPhoto(file: File) {
  const mime = file.type;
  if (
    file.size > MAX_PHOTO_BYTES ||
    !file.size ||
    (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp')
  )
    return null;
  const source = Buffer.from(await file.arrayBuffer());
  try {
    await assertSingleFrameImage(source, mime);
    return await sharp(source, { limitInputPixels: 25_000_000, failOn: 'warning' })
      .rotate()
      .resize({ width: 3000, height: 3000, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 90 })
      .toBuffer();
  } catch {
    return null;
  }
}

type PaymentActor = Parameters<typeof subjectFromSession>[0] & {
  organizationId: string;
  isSupportSession?: boolean;
};

export async function photoPayment(db: ScopedDb, user: PaymentActor, id: string) {
  if (!id || user.isSupportSession) return null;
  const payment = await db.pharmacyTender.findFirst({
    where: {
      id,
      organizationId: user.organizationId,
      OR: [{ type: 'BANK_TRANSFER' }, { type: 'CARD', provider: MANUAL_CARD_PROVIDER }],
    },
    select: {
      id: true,
      actorId: true,
      branchId: true,
      businessDate: true,
      paymentPhoto: { select: { name: true, ownerType: true, ownerId: true } },
    },
  });
  if (!payment) return null;
  const reach = await branchReach(db, { organizationId: user.organizationId, actorId: user.id });
  if (!reach.branchIds.includes(payment.branchId)) return null;
  if (payment.actorId === user.id || reach.reason === 'owner') return payment;
  const subject = subjectFromSession(user);
  if (
    (await can(subject, 'pharmacy:manage', undefined, { db, source: 'REST' })) ||
    (await canAccessPharmacyFinance(user, { db, source: 'REST' }, 'finance:read'))
  )
    return payment;
  return null;
}

// The object is written outside the transaction. Recheck access and coordinate with
// day close before swapping the active photo. Each former registration stays bound.
export async function savePaymentPhoto(
  db: ScopedDb,
  user: PaymentActor,
  tenderId: string,
  name: string | null
) {
  const payment = await photoPayment(db, user, tenderId);
  if (!payment) return false;
  const { organizationId, id: actorId } = user;
  const { branchId, businessDate } = payment;
  await requirePharmacyDayOpen(db, { organizationId, branchId, actorId }, businessDate);
  const prior = await db.uploadedFile.updateMany({
    where: {
      organizationId,
      activePaymentTenderId: tenderId,
      ownerType: 'PHARMACY_PAYMENT_PHOTO',
      ownerId: tenderId,
    },
    data: { activePaymentTenderId: null },
  });
  if (name) {
    await registerUpload(db, { name, uploadedById: actorId });
    await claimUploadReference(db, {
      ref: '/api/files/' + name,
      userId: actorId,
      owner: { type: 'PHARMACY_PAYMENT_PHOTO', id: tenderId },
    });
    await db.uploadedFile.update({
      where: { organizationId_name: { organizationId, name } },
      data: { activePaymentTenderId: tenderId },
    });
  } else if (!prior.count) return false;
  const action = 'pharmacySales.paymentPhoto';
  await recordAudit(
    {
      organizationId,
      actorId,
      actorType: 'USER',
      source: 'REST_API',
      action,
      category: categoryForPath(action),
      operation: !name ? 'DELETE' : prior.count ? 'UPDATE' : 'CREATE',
      targetType: 'PharmacyTender',
      targetId: tenderId,
      outcome: 'SUCCESS',
      metadata: { branchId },
    },
    db
  );
  return true;
}
