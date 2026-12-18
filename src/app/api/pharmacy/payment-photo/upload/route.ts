import { randomUUID } from 'node:crypto';
import { responseForPasswordChange } from '@/lib/auth/session-state';
import { trustedRequestOrigin } from '@/lib/http-origin';
import {
  encodePaymentPhoto,
  MAX_PHOTO_BYTES,
  photoPayment,
  savePaymentPhoto,
} from '@/lib/pharmacy/payment-photo';
import { PharmacySettlementError } from '@/lib/pharmacy/settlement';
import { putUpload, deleteUpload } from '@/lib/storage';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { uploadPost } from '@/lib/uploads/multipart-request';

export const POST = uploadPost(async (request, readUploadForm) => {
  try {
    const actor = await resolveTenantActor({ request });
    if (!actor?.session.user?.id) return new Response('Sign in first.', { status: 401 });
    if (request.headers.get('origin') !== trustedRequestOrigin(request))
      return new Response('Forbidden.', { status: 403 });
    const organizationId = actor.organization.id;
    const user = { ...actor.session.user, organizationId };
    const tenderId = new URL(request.url).searchParams.get('tender') ?? '';
    const options = { userId: user.id };
    const allowed = await withTenantDb(
      organizationId,
      (db) => photoPayment(db, user, tenderId),
      options
    );
    if (!allowed) return new Response('Not found', { status: 404 });
    const form = await readUploadForm(user.id, organizationId, 'text', MAX_PHOTO_BYTES).catch(
      () => undefined
    );
    if (form instanceof Response) return form;
    if (form === undefined) return new Response('Incomplete upload.', { status: 400 });
    const file = form?.get('file');
    if (!form || (file instanceof File && file.size > MAX_PHOTO_BYTES))
      return new Response('Choose a photo no larger than 10 MB.', { status: 413 });
    let name: string | null = null;
    if (form.get('operation') !== 'remove') {
      const image = file instanceof File && (await encodePaymentPhoto(file));
      if (!image)
        return new Response('Choose a single JPEG, PNG or WebP photo up to 25 megapixels.', {
          status: 415,
        });
      name = 'payment-' + randomUUID() + '.jpg';
      await putUpload(organizationId, name, image, 'image/jpeg');
    }
    let saved = false;
    try {
      saved = await withTenantDb(
        organizationId,
        (db) => savePaymentPhoto(db, user, tenderId, name),
        options
      );
    } finally {
      if (!saved && name) await deleteUpload(organizationId, name).catch(() => undefined);
    }
    return saved ? new Response(null, { status: 204 }) : new Response('Not found', { status: 404 });
  } catch (error) {
    if (error instanceof PharmacySettlementError && error.reason === 'DAY_CLOSED')
      return new Response('The day is closed. Payment photos are read-only.', { status: 409 });
    return (
      responseForPasswordChange(error) ??
      new Response('Payment photo unavailable. Try again.', { status: 503 })
    );
  }
});
export {
  uploadMethodResponse as GET,
  uploadMethodResponse as HEAD,
  uploadMethodResponse as PUT,
  uploadMethodResponse as PATCH,
  uploadMethodResponse as DELETE,
  uploadMethodResponse as OPTIONS,
} from '@/lib/uploads/multipart-request';
