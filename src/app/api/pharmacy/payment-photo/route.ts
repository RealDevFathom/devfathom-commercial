import { responseForPasswordChange } from '@/lib/auth/session-state';
import { photoPayment } from '@/lib/pharmacy/payment-photo';
import { pharmacyDayClosedForTrading } from '@/lib/pharmacy/settlement';
import { getUpload } from '@/lib/storage';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';

export async function GET(request: Request) {
  try {
    const actor = await resolveTenantActor({ request });
    if (!actor?.session.user?.id) return new Response('Unauthorized', { status: 401 });
    const tenderId = new URL(request.url).searchParams.get('tender') ?? '';
    const organizationId = actor.organization.id;
    const status = new URL(request.url).searchParams.has('status');
    const result = await withTenantDb(
      organizationId,
      async (db) => {
        const payment = await photoPayment(db, { ...actor.session.user, organizationId }, tenderId);
        if (!payment) return null;
        const file = payment.paymentPhoto;
        const name =
          file?.ownerType === 'PHARMACY_PAYMENT_PHOTO' && file.ownerId === tenderId
            ? file.name
            : null;
        const closed =
          status &&
          (await pharmacyDayClosedForTrading(
            db,
            {
              organizationId,
              actorId: actor.session.user.id,
              branchId: payment.branchId,
            },
            payment.businessDate
          ));
        return { name, closed };
      },
      { userId: actor.session.user.id }
    );
    if (result && status)
      return Response.json(
        { attached: !!result.name, editable: !result.closed },
        { headers: { 'Cache-Control': 'private, no-store' } }
      );
    if (!result?.name) return new Response('Not found', { status: 404 });
    return new Response(new Uint8Array(await getUpload(organizationId, result.name)), {
      headers: {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  } catch (error) {
    return (
      responseForPasswordChange(error) ??
      new Response('Payment photo unavailable.', { status: 503 })
    );
  }
}
