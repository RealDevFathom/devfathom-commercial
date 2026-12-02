import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { can, subjectFromSession } from '@/lib/abac';
import { evaluateSessionUser, responseForPasswordChange } from '@/lib/auth/session-state';
import { trustedRequestOrigin } from '@/lib/http-origin';
import { MenuExtractionError } from '@/lib/restaurant/menu-extraction';
import {
  createMenuImport,
  MenuImportError,
  type CreateMenuImportResult,
} from '@/lib/restaurant/menu-import';
import {
  MAX_UPLOAD_BYTES,
  MENU_IMPORT_SIZE_MESSAGE,
  MENU_IMPORT_UPLOAD_URL,
} from '@/lib/restaurant/menu-import-upload-contract';
import { ALLOWED_MENU_UPLOAD_TYPES, MenuUploadError } from '@/lib/restaurant/menu-import-uploads';
import { StorageUnavailableError } from '@/lib/storage';
import { DEMO_UNAVAILABLE_MESSAGE, isDemoProcedureBlocked } from '@/lib/tenancy/demo-isolation';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { uploadPost } from '@/lib/uploads/multipart-request';
import { categoryForPath, ipFromHeaders, recordAudit } from '@/server/audit';
import { assertModuleLicensed, createTRPCContext, type TRPCContext } from '@/server/trpc';

export const runtime = 'nodejs';

// Keep the existing audit action and demo restriction when changing transport.
const ACTION = 'restaurantMenuImport.upload';
const UNSUPPORTED_TYPE = 'Upload a PNG, JPEG, WebP or PDF of the menu.';
const metadata = z.object({
  fileName: z.string().trim().min(1).max(255),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
});

function message(status: number, text: string) {
  return new Response(text, { status });
}

function isSameOrigin(request: Request) {
  const site = request.headers.get('sec-fetch-site');
  try {
    return (
      request.headers.get('origin') === trustedRequestOrigin(request) &&
      (!site || site === 'same-origin' || site === 'none')
    );
  } catch {
    return false;
  }
}

/**
 * Import prepares an organization-wide draft, not a branch publication. Admit
 * the upload through an active branch the member can work in. The server
 * derives that branch from the same assignment/primary-branch/organization
 * configuration rules as other restaurant back-office operations.
 */
async function admittedBranch(ctx: TRPCContext, organizationId: string) {
  const user = ctx.session!.user;
  const activeBranch = { organizationId, active: true };
  const assigned = await ctx.db.restaurantBranch.findFirst({
    where: {
      ...activeBranch,
      OR: [
        { assignments: { some: { organizationId, userId: user.id } } },
        { staffProfiles: { some: { organizationId, userId: user.id, status: 'ACTIVE' } } },
      ],
    },
    orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
    select: { id: true },
  });
  if (assigned) return assigned;
  if (
    !(await can(subjectFromSession(user), 'restaurant:configure', undefined, {
      db: ctx.db,
      source: 'REST',
      ip: ctx.requestMeta.ip,
    }))
  )
    return null;
  return ctx.db.restaurantBranch.findFirst({
    where: activeBranch,
    orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
    select: { id: true },
  });
}

function uploadError(error: unknown) {
  const accountGate = responseForPasswordChange(error);
  if (accountGate) return accountGate;
  if (error instanceof TRPCError && error.code === 'FORBIDDEN') return message(403, error.message);
  if (
    (error instanceof MenuExtractionError && error.reason === 'ADAPTER_UNAVAILABLE') ||
    error instanceof StorageUnavailableError
  )
    return message(503, 'Menu uploads are unavailable.');
  if (error instanceof MenuUploadError) {
    if (error.reason === 'TOO_LARGE') return message(413, MENU_IMPORT_SIZE_MESSAGE);
    if (error.reason === 'UNSUPPORTED_TYPE' || error.reason === 'TYPE_MISMATCH') {
      return message(415, error.message);
    }
    return message(400, error.message);
  }
  if (error instanceof MenuImportError) {
    if (error.reason === 'ALREADY_IMPORTED' || error.reason === 'INVALID_STATE') {
      return message(409, error.message);
    }
    if (error.reason === 'NOT_FOUND' || error.reason === 'MERGE_TARGET_NOT_FOUND') {
      return message(404, error.message);
    }
    return message(400, error.message);
  }
  return message(500, 'The menu could not be uploaded. Try again shortly.');
}

export const POST = uploadPost(async (request, readUploadForm) => {
  if (!isSameOrigin(request)) return message(403, 'Forbidden.');

  let actor: Awaited<ReturnType<typeof resolveTenantActor>>;
  try {
    actor = await resolveTenantActor({ request });
  } catch (error) {
    return uploadError(error);
  }
  if (!actor?.session.user?.id) return message(401, 'Sign in to upload a menu.');
  const { organization, session } = actor;
  const user = session.user;
  if (user.organizationId !== organization.id) return message(403, 'Forbidden.');

  let branchId: string | undefined;
  let result: CreateMenuImportResult | undefined;
  function respond(response: Response) {
    response.headers.set('Cache-Control', 'private, no-store');
    recordAudit({
      organizationId: organization.id,
      actorType: 'USER',
      actorId: user.id,
      actorName: user.name,
      actorEmail: user.email,
      actorRole: user.role,
      source: 'REST_API',
      category: categoryForPath(ACTION),
      operation: 'CREATE',
      action: ACTION,
      httpMethod: 'POST',
      path: MENU_IMPORT_UPLOAD_URL,
      ip: ipFromHeaders(request.headers),
      userAgent: request.headers.get('user-agent'),
      statusCode: response.status,
      outcome: response.ok ? 'SUCCESS' : 'FAILURE',
      targetType: result ? 'RestaurantMenuImport' : undefined,
      targetId: result?.importId,
      description: result
        ? result.deduplicated
          ? 'Resumed an existing menu import for an identical upload'
          : `Uploaded a menu for import (${result.pageCount} page(s))`
        : undefined,
      metadata: {
        ...(branchId ? { branchId } : {}),
        ...(actor?.support
          ? {
              supportSessionId: actor.support.supportSessionId,
              platformUserId: actor.support.platformUserId,
              actingAsTenantUserId: user.id,
            }
          : {}),
      },
    });
    return response;
  }

  try {
    const verdict = evaluateSessionUser(user);
    if (!verdict.ok) {
      return respond(message(verdict.kind === 'session-ended' ? 401 : 403, verdict.message));
    }
    if (organization.isDemo && isDemoProcedureBlocked(ACTION, 'mutation')) {
      return respond(message(403, DEMO_UNAVAILABLE_MESSAGE));
    }
    const ctx = await createTRPCContext({
      req: request,
      session,
      organization,
      support: actor.support,
    });
    if (
      !(await can(subjectFromSession(user), 'menu:import', undefined, {
        db: ctx.db,
        source: 'REST',
        ip: ctx.requestMeta.ip,
      }))
    )
      return respond(message(403, 'You do not have permission to import menus.'));
    assertModuleLicensed(ctx, 'restaurant-menu');
    const branch = await admittedBranch(ctx, organization.id);
    if (!branch)
      return respond(message(403, 'You are not authorized for an active restaurant branch.'));
    branchId = branch.id;

    if (!/^multipart\/form-data(?:;|$)/i.test(request.headers.get('content-type') ?? '')) {
      return respond(message(400, 'The upload was incomplete or not a multipart form.'));
    }
    let form: FormData;
    try {
      const uploaded = await readUploadForm(user.id, organization.id, 'text', MAX_UPLOAD_BYTES);
      if (uploaded instanceof Response) return respond(uploaded);
      if (!uploaded) return respond(message(413, MENU_IMPORT_SIZE_MESSAGE));
      form = uploaded;
    } catch {
      return respond(message(400, 'The upload was incomplete or not a multipart form.'));
    }
    if (
      form.getAll('file').length !== 1 ||
      form.getAll('idempotencyKey').length > 1 ||
      [...form.keys()].some((name) => name !== 'file' && name !== 'idempotencyKey')
    ) {
      return respond(message(400, 'Send one menu file with valid upload details.'));
    }
    const file = form.get('file');
    if (!(file instanceof File) || file.size === 0) {
      return respond(message(400, 'Choose a nonempty menu file.'));
    }
    if (file.size > MAX_UPLOAD_BYTES) return respond(message(413, MENU_IMPORT_SIZE_MESSAGE));

    // Multipart serializes an unknown browser type as application/octet-stream.
    // Treat it as undeclared, never as a replacement for sniffing the actual bytes.
    const declaredMimeType = file.type === 'application/octet-stream' ? null : file.type || null;
    if (declaredMimeType && !ALLOWED_MENU_UPLOAD_TYPES.some((type) => type === declaredMimeType)) {
      return respond(message(415, UNSUPPORTED_TYPE));
    }
    const input = metadata.safeParse({
      fileName: file.name,
      idempotencyKey: form.get('idempotencyKey') ?? undefined,
    });
    if (!input.success) return respond(message(400, 'Send a menu file with valid upload details.'));

    const workspace = await ctx.db.organization.findUnique({
      where: { id: organization.id },
      select: { currency: true },
    });
    result = await createMenuImport(ctx.db, organization.id, {
      ...input.data,
      content: Buffer.from(await file.arrayBuffer()),
      declaredMimeType,
      createdById: user.id,
      defaultCurrency: workspace?.currency ?? null,
    });
    return respond(Response.json(result));
  } catch (error) {
    return respond(uploadError(error));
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
