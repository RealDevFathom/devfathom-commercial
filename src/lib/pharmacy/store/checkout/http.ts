import 'server-only';

import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { trustedRequestOrigin } from '@/lib/http-origin';
import { readBoundedJson } from '@/lib/http/read-bounded-body';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { captureServerEvent } from '@/lib/posthog-server';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { matchesTenantRequestOrigin } from '@/lib/tenancy/tenant-request-origin';
import type { uploadPost } from '@/lib/uploads/multipart-request';
import { PharmacyCustomerOrderError } from '../../customer-ordering';
import { MAX_PRESCRIPTION_FILE_BYTES } from '../../prescription-files';
import { resolvePublicShop } from '../catalog/read';
import { startStoreOtp, verifyStoreOtp, signOutStore, readStoreSession } from '../identity';
import { recentOrders, submitOrder } from './orders';
import { checkoutSchema, lockShop, shopAddress } from './quote';

const phone = z.string().trim().min(7).max(32);
const actions = z.discriminatedUnion('action', [
  shopAddress.extend({ action: z.literal('start'), phone }),
  shopAddress.extend({
    action: z.literal('verify'),
    phone,
    otp: z.string().regex(/^\d{6}$/),
    displayName: z.string().trim().min(1).max(100),
  }),
  shopAddress.extend({ action: z.literal('status') }),
  shopAddress.extend({ action: z.literal('signOut') }),
]);

const cookieName = 'df_pharmacy_shop';
function readCookie(request: Request) {
  return (
    request.headers
      .get('cookie')
      ?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(cookieName + '='))
      ?.slice(cookieName.length + 1) ?? ''
  );
}

function reply(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
function authenticated(request: Request, token: string, expiresAt: Date) {
  const response = reply({ ok: true });
  const secure = trustedRequestOrigin(request).startsWith('https:') ? '; Secure' : '';
  response.headers.set(
    'Set-Cookie',
    `${cookieName}=${token}; Path=/api/pharmacy/shop; HttpOnly; SameSite=Strict; Expires=${expiresAt.toUTCString()}${secure}`
  );
  return response;
}
const invalid = () => reply({ error: 'Check the details and try again.' }, 400);
const offline = () => reply({ error: 'This store or branch is unavailable.' }, 404);
const signIn = () => reply({ error: 'Sign in again to place this order.' }, 401);
const limited = () => reply({ error: 'Too many requests. Wait a few minutes and try again.' }, 429);
function failure(error: unknown) {
  if (error instanceof PharmacyCustomerOrderError) {
    if (error.reason === 'REQUEST_KEY_CONFLICT')
      return reply(
        {
          error: 'This order reference has already been used. Check My orders before trying again.',
        },
        409
      );
    return reply(
      {
        error:
          'Stock, prices or shop settings have changed. Refresh the store and review your basket.',
      },
      409
    );
  }
  if (error instanceof z.ZodError || (error instanceof TRPCError && error.code === 'BAD_REQUEST'))
    return reply(
      {
        error:
          'Check your prescription. Use one clear PNG, JPEG or WebP image up to 5 MB for items that require it.',
      },
      400
    );
  return reply(
    { error: 'The pharmacy could not confirm this request. Check My orders before retrying.' },
    503
  );
}

function sameOrigin(request: Request) {
  return !!request.headers.get('origin') && matchesTenantRequestOrigin(request);
}

export async function storeSession(request: Request) {
  if (!sameOrigin(request))
    return reply({ error: 'Open this store on its pharmacy website.' }, 403);
  if (
    request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
  )
    return invalid();
  const body = await readBoundedJson(request, 2048).catch(() => null);
  if (!body || body.tooLarge) return invalid();
  const result = actions.safeParse(body.value);
  if (!result.success) return invalid();
  const input = result.data;
  const { shopKey, branchId, action } = input;
  try {
    if (
      (action === 'start' || action === 'verify') &&
      !(
        await rateLimit(
          'shop:otp:' + action + ':' + clientIp(request),
          action === 'start' ? 10 : 20,
          600000
        )
      ).ok
    )
      return limited();
    const org = await resolvePublicShop(request, shopKey);
    if (!org) return offline();
    const scope = { organizationId: org.id, branchId };
    const token = readCookie(request);
    return await withTenantDb(org.id, async (db) => {
      await lockShop(db, scope, shopKey);
      switch (input.action) {
        case 'start': {
          const sent = await startStoreOtp(db, scope, input.phone);
          return sent
            ? reply({ ok: true })
            : reply(
                {
                  error:
                    'Could not send a WhatsApp code. Check the number or contact the pharmacy.',
                },
                503
              );
        }
        case 'verify': {
          const session = await verifyStoreOtp(db, scope, input);
          // Commit failed guesses too. Throwing here would reset the attempt counter.
          if (!session)
            return reply(
              { error: 'Could not verify this code. Request a new one or contact the pharmacy.' },
              400
            );
          if (token) await signOutStore(db, scope, token);
          return authenticated(request, session.token, session.expiresAt);
        }
        case 'signOut':
          await signOutStore(db, scope, token);
          return authenticated(request, '', new Date(0));
        case 'status': {
          const session = await readStoreSession(db, scope, token);
          return session
            ? reply({ signedIn: true, orders: await recentOrders(db, scope, session.customerId) })
            : reply({ signedIn: false, orders: [] });
        }
      }
    });
  } catch (error) {
    return failure(error);
  }
}

export const storeCheckout: Parameters<typeof uploadPost>[0] = async (request, readForm) => {
  if (!sameOrigin(request))
    return reply({ error: 'Open this store on its pharmacy website.' }, 403);
  const params = new URL(request.url).searchParams;
  const target = shopAddress.safeParse(Object.fromEntries(params));
  if (!target.success || params.size !== 2) return invalid();
  const { shopKey, branchId } = target.data;
  const token = readCookie(request);
  if (!token) return signIn();
  try {
    const org = await resolvePublicShop(request, shopKey);
    if (!org) return offline();
    const scope = { organizationId: org.id, branchId };
    // No database transaction remains open while a mobile connection uploads.
    const session = await withTenantDb(org.id, async (db) => {
      await lockShop(db, scope, shopKey);
      return readStoreSession(db, scope, token);
    });
    if (!session) return signIn();
    const { customerId } = session;
    if (!(await rateLimit('shop:checkout:' + org.id + ':' + customerId, 20, 600000)).ok)
      return limited();
    const form = await readForm(
      'shop:' + customerId,
      org.id,
      'json',
      MAX_PRESCRIPTION_FILE_BYTES
    ).catch(() => null);
    if (form instanceof Response) return form;
    if (
      !form ||
      form.getAll('order').length !== 1 ||
      form.getAll('prescription').length > 1 ||
      [...form.keys()].some((k) => k !== 'order' && k !== 'prescription')
    )
      return invalid();
    const raw = form.get('order');
    const file = form.get('prescription');
    if (typeof raw !== 'string' || raw.length > 16384) return invalid();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return invalid();
    }
    const order = checkoutSchema.safeParse(parsed);
    if (!order.success || order.data.shopKey !== shopKey || order.data.branchId !== branchId)
      return invalid();
    if (
      file !== null &&
      (typeof file === 'string' || !file.size || file.size > MAX_PRESCRIPTION_FILE_BYTES)
    )
      return invalid();
    const saved = await submitOrder({
      organizationId: org.id,
      token,
      customerId,
      input: order.data,
      ip: clientIp(request),
      photo: file
        ? { contentType: file.type, bytes: Buffer.from(await file.arrayBuffer()) }
        : undefined,
    });
    // Personless, with nothing from the basket: it can reveal a customer's health.
    if (saved) {
      await captureServerEvent('online_order_submitted', {
        organization_id: org.id,
        branch_id: branchId,
        has_prescription_upload: file !== null,
      });
    }
    return saved ? reply({ order: saved }) : signIn();
  } catch (error) {
    return failure(error);
  }
};
