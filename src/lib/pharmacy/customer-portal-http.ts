import 'server-only';

import { after } from 'next/server';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { trustedRequestOrigin } from '@/lib/http-origin';
import { readBoundedBody } from '@/lib/http/read-bounded-body';
import { hasModule, resolveOrganizationEntitlements } from '@/lib/entitlements';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import {
  isTenantLifecycleAccessible,
  requestHost,
  resolveOrganizationForRequest,
} from '@/lib/tenancy/host';
import { matchesTenantRequestOrigin } from '@/lib/tenancy/tenant-request-origin';
import { withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { recordAudit } from '@/server/audit';

import {
  cancelPortalRequest,
  portalCodeSender,
  createPortalRequest,
  hashPortalSecret,
  PharmacyPortalError,
  PORTAL_LINK_PATTERN,
  PORTAL_SESSION_COOKIE,
  readPortalHome,
  readPortalSession,
  signOutPortal,
  startPortalSignIn,
  verifyPortalSignIn,
  type PortalSession,
} from './customer-portal';
import {
  portalSyntheticSender,
  portalWhatsAppReady,
  readPortalWhatsAppConfig,
  reportPortalFailure,
} from './portal-delivery';
import { portalSignInMessages } from './portal-sign-in-messages';
import {
  discardPrescriptionFile,
  MAX_PRESCRIPTION_FILE_BYTES,
  persistPrescriptionFile,
} from './prescription-files';
import { createWhatsAppProvider, readWhatsAppConfig } from './whatsapp/provider';

const MAX_BODY_BYTES = 16 * 1024;
const TEN_MINUTES = 10 * 60_000;

type Json = Record<string, unknown>;
const json = (body: Json, status = 200, headers: HeadersInit = {}) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store', ...headers } });

export const portalResponse = {
  tooLarge: () => json({ ok: false, message: 'Request body too large.' }, 413),
  notFound: () => json({ ok: false, message: portalSignInMessages.invalidLink }, 404),
  invalid: (message = 'This request could not be completed.') => json({ ok: false, message }, 400),
  signedOut: () => json({ ok: false, message: 'Please sign in again.' }, 401),
  unexpected: () =>
    json(
      {
        ok: false,
        message: portalSignInMessages.unexpected,
        reference: reportPortalFailure('UNEXPECTED'),
      },
      500
    ),
  limited: (retryAfter: number) => {
    const minutes = Math.max(1, Math.ceil(retryAfter / 60));
    return json(
      {
        ok: false,
        message: `Too many tries. Please wait ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`,
      },
      429,
      { 'Retry-After': String(Math.max(1, retryAfter)) }
    );
  },
};

const tokenSchema = z.string().regex(PORTAL_LINK_PATTERN);
const note = z.string().trim().max(500).optional();
const requestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('REFILL'), saleId: z.string().trim().min(1).max(128), note }).strict(),
  z
    .object({
      kind: z.literal('KHATA_PAYMENT'),
      familyAccountId: z.string().trim().min(1).max(128),
      amountMinor: z.number().int().positive().max(2147483647),
      // Last 4–6 digits of the Raast transaction ID, as at the counter.
      payerReference: z.string().regex(/^\d{4,6}$/),
    })
    .strict(),
]);

const PORTAL_ERROR_MESSAGES: Record<PharmacyPortalError['reason'], string> = {
  CUSTOMER_NOT_FOUND: portalSignInMessages.invalidLink,
  PHONE_REQUIRED: portalSignInMessages.invalidLink,
  LINK_INVALID: portalSignInMessages.invalidLink,
  LINK_LOCKED: portalSignInMessages.invalidLink,
  CODE_INVALID: 'That code is not valid. Request a new code.',
  SEND_FAILED: portalSignInMessages.delivery,
  SALE_NOT_FOUND: 'Choose one of your receipts.',
  ACCOUNT_NOT_FOUND: 'Choose one of your khata accounts.',
  RAAST_NOT_CONFIGURED: 'This pharmacy does not accept Raast payments yet.',
  REQUEST_NOT_FOUND: 'This request can no longer be changed.',
  INVALID_STATE: 'This request can no longer be changed.',
  KIND_NOT_ALLOWED: 'This request could not be completed.',
};

export async function readPortalRequestBody(request: Request): Promise<{ body: unknown } | null> {
  try {
    const raw = await readBoundedBody(request, MAX_BODY_BYTES);
    if (raw === null) return null;
    return { body: JSON.parse(new TextDecoder().decode(raw)) };
  } catch {
    return { body: null };
  }
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=') || null;
  }
  return null;
}

function sessionCookie(request: Request, value: string, expires: Date) {
  const secure = trustedRequestOrigin(request).startsWith('https:') ? '; Secure' : '';
  return `${PORTAL_SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Expires=${expires.toUTCString()}${secure}`;
}

async function gate(keys: Array<[string, number]>): Promise<number | null> {
  for (const [key, limit] of keys) {
    const result = await rateLimit(`pharmacy-portal:${key}`, limit, TEN_MINUTES);
    if (!result.ok) return result.retryAfter;
  }
  return null;
}

export async function limitPortalRequest(request: Request): Promise<Response | null> {
  const blocked = await gate([[`request-ip:${clientIp(request)}`, 20]]);
  return blocked === null ? null : portalResponse.limited(blocked);
}

/**
 * Resolves the pharmacy tenant from the host. Returns null for a shared host, a
 * cross-origin browser request, an inaccessible tenant or one without pharmacy.
 */
export async function portalContext(request: Request) {
  if (!matchesTenantRequestOrigin(request)) return null;
  const organization = await resolveOrganizationForRequest(request);
  if (!organization || !isTenantLifecycleAccessible(organization.status)) return null;
  const organizationId = organization.id;
  const licensed = await withTenantDb(organizationId, async (db) => {
    const entitlements = await resolveOrganizationEntitlements(organizationId, db);
    return hasModule(entitlements, 'pharmacy-counter');
  });
  if (!licensed) return null;
  const tenant = organization;
  const ip = clientIp(request);

  const inTenant = <T>(run: (db: ScopedDb) => Promise<T>) => withTenantDb(organizationId, run);
  const sessionToken = readCookie(request, PORTAL_SESSION_COOKIE);
  const sessionInTenant = (db: ScopedDb) => readPortalSession(db, organizationId, sessionToken);
  const withSession = async (run: (db: ScopedDb, session: PortalSession) => Promise<Response>) =>
    inTenant(async (db) => {
      const session = await sessionInTenant(db);
      return session ? run(db, session) : portalResponse.signedOut();
    });

  async function uploadPrescription(
    readForm: (customerId: string, organizationId: string) => Promise<FormData | Response | null>
  ) {
    try {
      const session = await inTenant(sessionInTenant);
      if (!session) return portalResponse.signedOut();
      let form: FormData;
      try {
        const result = await readForm(`portal-customer:${session.customerId}`, organizationId);
        if (result instanceof Response) return result;
        if (!result) return json({ ok: false, message: 'The photo must be 5 MB or smaller.' }, 413);
        form = result;
      } catch {
        return portalResponse.invalid('The photo upload was incomplete. Try again.');
      }

      const file = form.get('file');
      if (!(file instanceof File) || file.size === 0)
        return portalResponse.invalid('Choose a PNG, JPEG or WebP photo.');
      if (file.size > MAX_PRESCRIPTION_FILE_BYTES)
        return json({ ok: false, message: 'The photo must be 5 MB or smaller.' }, 413);
      const imageType = z.enum(['image/png', 'image/jpeg', 'image/webp']).safeParse(file.type);
      if (!imageType.success) return portalResponse.invalid('Choose a PNG, JPEG or WebP photo.');
      const parsedNote = note.safeParse(form.get('note') ?? undefined);
      if (!parsedNote.success) return portalResponse.invalid('Keep the note to 500 characters.');
      const dataBase64 = Buffer.from(await file.arrayBuffer()).toString('base64');

      // A session revoked during the upload cannot write. Keep the same private
      // store and bounded image validation as the staff prescription flow.
      // The file is written outside the transaction. It is removed only when the
      // transaction body itself threw, which rolls the request row back, so nothing points
      // at it. Once the body has finished the row may be committed, so an error after that
      // point (the commit, its acknowledgement, anything later) never deletes the file:
      // when the code cannot know whether the commit happened, it keeps the photo. An
      // orphan file is recoverable; a lost prescription photo is not.
      let storedRef: string | null = null;
      let bodyFinished = false;
      try {
        return await withSession(async (db, current) => {
          if (current.sessionId !== session.sessionId) return portalResponse.signedOut();
          const customer = await db.pharmacyCustomer.findFirst({
            where: { id: current.customerId, organizationId },
            select: { patientId: true },
          });
          if (!customer) return portalResponse.signedOut();
          const file = await persistPrescriptionFile(
            organizationId,
            `portal-customer:${current.customerId}`,
            {
              patientId: customer.patientId,
              contentType: imageType.data,
              dataBase64,
            }
          );
          storedRef = file.sourceFileRef;
          const created = await createPortalRequest(db, current, {
            kind: 'RX_ORDER',
            prescriptionFileRef: file.sourceFileRef,
            note: parsedNote.data,
          });
          // Same transaction as the request. Identity and ids only: no file reference,
          // note or other health detail.
          await recordAudit(
            {
              organizationId,
              actorType: 'ANONYMOUS',
              actorName: `portal-customer:${current.customerId}`,
              source: 'REST_API',
              category: 'PHARMACY',
              operation: 'CREATE',
              action: 'pharmacyPortal.uploadPrescription',
              description: 'Patient uploaded a prescription through the portal',
              targetType: 'PharmacyCustomerPortalRequest',
              targetId: created.id,
              httpMethod: 'POST',
              path: '/api/pharmacy/portal/prescription-upload',
              ip,
              metadata: {
                branchId: current.branchId,
                customerId: current.customerId,
                kind: 'RX_ORDER',
              },
            },
            db
          );
          bodyFinished = true;
          return json({ ok: true, request: created });
        });
      } catch (error) {
        if (storedRef && !bodyFinished) {
          try {
            await discardPrescriptionFile(organizationId, storedRef);
          } catch {
            // Never masks the original error; no patient detail or file reference.
            console.error('Portal prescription cleanup failed after a failed upload.');
          }
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof PharmacyPortalError)
        return portalResponse.invalid(PORTAL_ERROR_MESSAGES[error.reason]);
      if (error instanceof TRPCError && error.code === 'BAD_REQUEST')
        return portalResponse.invalid(error.message);
      throw error;
    }
  }

  async function handle(action: string, body: unknown): Promise<Response> {
    try {
      if (action === 'start') {
        const parsed = z.object({ token: tokenSchema }).strict().safeParse(body);
        if (!parsed.success) return portalResponse.invalid(portalSignInMessages.invalidLink);
        const fingerprint = hashPortalSecret(parsed.data.token).slice(0, 32);
        const blocked = await gate([
          [`ip:${ip}`, 30],
          [`start:${fingerprint}`, 5],
        ]);
        if (blocked) return portalResponse.limited(blocked);
        const config = await readPortalWhatsAppConfig(organizationId, readWhatsAppConfig());
        const synthetic = portalSyntheticSender(tenant, requestHost(request), config);
        if (!synthetic && !portalWhatsAppReady(organizationId, config))
          return portalResponse.invalid(portalSignInMessages.setup);
        const send =
          synthetic ?? portalCodeSender(config, createWhatsAppProvider(config), organizationId);
        // The HTTP response cannot depend on a private lookup, phone or provider latency.
        after(async () => {
          try {
            await inTenant((db) => startPortalSignIn(db, organizationId, parsed.data.token, send));
          } catch (error) {
            if (!(error instanceof PharmacyPortalError)) reportPortalFailure('UNEXPECTED');
            else if (error.deliveryFailure) {
              const { errorName, providerStatus } = error.deliveryFailure;
              console.error('pharmacy.portal.delivery', {
                organizationId,
                errorName,
                providerStatus,
              });
            } else if (error.reason === 'SEND_FAILED') reportPortalFailure('SEND_FAILED');
          }
        });
        return json({ ok: true }, 202);
      }
      if (action === 'verify') {
        const parsed = z
          .object({ token: tokenSchema, otp: z.string().regex(/^\d{6}$/) })
          .strict()
          .safeParse(body);
        if (!parsed.success) return portalResponse.invalid();
        const fingerprint = hashPortalSecret(parsed.data.token).slice(0, 32);
        const blocked = await gate([
          [`ip:${ip}`, 30],
          [`verify:${fingerprint}`, 10],
        ]);
        if (blocked) return portalResponse.limited(blocked);
        // Missing, inactive and incorrect codes have different database work. Bound
        // that work and release all unauthenticated results on the same clock.
        const release = new Promise<void>((resolve) => setTimeout(resolve, 2500));
        const result = await withTenantDb(
          organizationId,
          (db) => verifyPortalSignIn(db, organizationId, parsed.data.token, parsed.data.otp),
          { maxWait: 500, timeout: 1500 }
        ).catch(() => null);
        await release;
        if (!result) return portalResponse.unexpected();
        if (!result.ok) return portalResponse.invalid(PORTAL_ERROR_MESSAGES.CODE_INVALID);
        return json({ ok: true }, 200, {
          'Set-Cookie': sessionCookie(request, result.sessionToken, result.expiresAt),
        });
      }
      if (action === 'sign-out') {
        await inTenant(async (db) => {
          const session = await readPortalSession(
            db,
            organizationId,
            readCookie(request, PORTAL_SESSION_COOKIE)
          );
          if (session) await signOutPortal(db, session);
        });
        return json({ ok: true }, 200, {
          'Set-Cookie': sessionCookie(request, '', new Date(0)),
        });
      }
      if (action === 'me') {
        return await withSession(async (db, session) =>
          json({ ok: true, home: await readPortalHome(db, session) })
        );
      }
      if (action === 'cancel') {
        const parsed = z
          .object({ requestId: z.string().trim().min(1).max(128) })
          .strict()
          .safeParse(body);
        if (!parsed.success) return portalResponse.invalid();
        return await withSession(async (db, session) => {
          await cancelPortalRequest(db, session, parsed.data.requestId);
          return json({ ok: true });
        });
      }
      if (action === 'request') {
        const parsed = requestSchema.safeParse(body);
        if (!parsed.success) return portalResponse.invalid();
        const blocked = await gate([[`request-ip:${ip}`, 20]]);
        if (blocked) return portalResponse.limited(blocked);
        return await withSession(async (db, session) =>
          json({ ok: true, request: await createPortalRequest(db, session, parsed.data) })
        );
      }
      return portalResponse.notFound();
    } catch (error) {
      if (error instanceof PharmacyPortalError)
        return portalResponse.invalid(PORTAL_ERROR_MESSAGES[error.reason]);
      if (error instanceof TRPCError && error.code === 'BAD_REQUEST')
        return portalResponse.invalid(error.message);
      return portalResponse.unexpected();
    }
  }

  return { organization, handle, uploadPrescription };
}
