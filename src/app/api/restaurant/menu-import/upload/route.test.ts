// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_UPLOAD_BYTES,
  MENU_IMPORT_SIZE_MESSAGE,
  MENU_IMPORT_UPLOAD_URL,
} from '@/lib/restaurant/menu-import-upload-contract';
import { MenuExtractionError } from '@/lib/restaurant/menu-extraction';
import { StorageUnavailableError } from '@/lib/storage';
import { validateMenuUpload } from '@/lib/restaurant/menu-import-uploads';

const mocks = vi.hoisted(() => ({
  resolveTenantActor: vi.fn(),
  createTRPCContext: vi.fn(),
  can: vi.fn(),
  branch: vi.fn(),
  currency: vi.fn(),
  createMenuImport: vi.fn(),
  recordAudit: vi.fn(),
  acquireSlot: vi.fn(),
  releaseSlot: vi.fn(),
  rateLimit: vi.fn(),
}));

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.resolveTenantActor }));
vi.mock('@/lib/abac', () => ({ can: mocks.can, subjectFromSession: (user: unknown) => user }));
vi.mock('@/server/trpc', async (load) => {
  const actual = await load<typeof import('@/server/trpc')>();
  return { ...actual, createTRPCContext: mocks.createTRPCContext };
});
vi.mock('@/lib/restaurant/menu-import', async (load) => {
  const actual = await load<typeof import('@/lib/restaurant/menu-import')>();
  return { ...actual, createMenuImport: mocks.createMenuImport };
});
vi.mock('@/server/audit', async (load) => {
  const actual = await load<typeof import('@/server/audit')>();
  return { ...actual, recordAudit: mocks.recordAudit };
});
vi.mock('@/lib/uploads/large-upload-slot', () => ({
  acquireLargeUploadSlot: mocks.acquireSlot,
}));
vi.mock('@/lib/rate-limit', async (load) => {
  const actual = await load<typeof import('@/lib/rate-limit')>();
  return { ...actual, rateLimit: mocks.rateLimit };
});

import { POST } from './route';

const origin = 'https://business-a.example.test';
const organization = { id: 'org-a', isDemo: false };
const user = { id: 'user-a', role: 'EMPLOYEE', status: 'ACTIVE', organizationId: organization.id };
const db = {
  restaurantBranch: { findFirst: mocks.branch },
  organization: { findUnique: mocks.currency },
};
const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const importResult = {
  importId: 'imp_1',
  status: 'PENDING_EXTRACTION',
  deduplicated: false,
  pageCount: 1,
};

function file(size = 16, type = 'image/png', signature = png) {
  const bytes = new Uint8Array(size);
  bytes.set(signature);
  return new File([bytes], 'synthetic-menu.png', { type });
}

function request(body: BodyInit, headers: Record<string, string> = {}) {
  return new Request(origin + MENU_IMPORT_UPLOAD_URL, {
    method: 'POST',
    headers: {
      origin,
      'sec-fetch-site': 'same-origin',
      'user-agent': 'Synthetic browser',
      ...headers,
    },
    body,
  });
}

function multipart(upload = file(), metadata: Record<string, string> = {}) {
  const form = new FormData();
  form.set('file', upload);
  for (const [key, value] of Object.entries(metadata)) form.set(key, value);
  return request(form);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolveTenantActor.mockResolvedValue({ session: { user }, organization, support: null });
  mocks.createTRPCContext.mockResolvedValue({
    session: { user },
    db,
    entitlements: { enabledModules: ['restaurant-menu'], modules: [] },
    requestMeta: { ip: null },
  });
  mocks.can.mockImplementation(async (_, action) => action === 'menu:import');
  mocks.branch.mockResolvedValue({ id: 'branch-a' });
  mocks.currency.mockResolvedValue({ currency: 'PKR' });
  mocks.rateLimit.mockResolvedValue({ ok: true });
  mocks.acquireSlot.mockResolvedValue(mocks.releaseSlot);
  // Exercise the real byte sniffer/page-size rules but do not touch storage or OCR.
  mocks.createMenuImport.mockImplementation(async (_db, _organizationId, input) => {
    validateMenuUpload(input);
    return importResult;
  });
});

describe('restaurant menu multipart upload', () => {
  it.each([20 * 1024 * 1024, MAX_UPLOAD_BYTES])(
    'queues %i bytes through a large-upload slot',
    async (size) => {
      const response = await POST(multipart(file(size), { idempotencyKey: 'synthetic-key' }));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(importResult);
      expect(response.headers.get('Content-Security-Policy')).toContain('nonce-');
      expect(mocks.acquireSlot).toHaveBeenCalledExactlyOnceWith(user.id, organization.id);
      expect(mocks.releaseSlot).toHaveBeenCalledTimes(1);
      expect(mocks.acquireSlot.mock.invocationCallOrder[0]!).toBeLessThan(
        mocks.createMenuImport.mock.invocationCallOrder[0]!
      );
      expect(mocks.createMenuImport.mock.invocationCallOrder[0]!).toBeLessThan(
        mocks.releaseSlot.mock.invocationCallOrder[0]!
      );
      const [scopedDb, organizationId, input] = mocks.createMenuImport.mock.calls[0]!;
      expect(scopedDb).toBe(db);
      expect(organizationId).toBe('org-a');
      expect(input.createdById).toBe('user-a');
      expect(input.defaultCurrency).toBe('PKR');
      expect(input.idempotencyKey).toBe('synthetic-key');
      expect(Buffer.isBuffer(input.content)).toBe(true);
      expect(input.content.subarray(0, 4)).toEqual(Buffer.from(png.subarray(0, 4)));
      expect(input.content.length).toBe(size);
      expect(mocks.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'restaurantMenuImport.upload',
          targetId: 'imp_1',
          userAgent: 'Synthetic browser',
          description: 'Uploaded a menu for import (1 page(s))',
          metadata: { branchId: 'branch-a' },
        })
      );
      expect(JSON.stringify(mocks.recordAudit.mock.calls)).not.toContain('synthetic-menu.png');
    }
  );

  it('returns a plain size error for a file one byte over the advertised limit', async () => {
    const response = await POST(multipart(file(MAX_UPLOAD_BYTES + 1)));
    expect(response.status).toBe(413);
    expect(response.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await response.text()).toBe(MENU_IMPORT_SIZE_MESSAGE);
    expect(mocks.createMenuImport).not.toHaveBeenCalled();
  });

  it('returns the same plain size error when the multipart stream exceeds the envelope', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_UPLOAD_BYTES));
        controller.enqueue(new Uint8Array(128 * 1024));
      },
      cancel,
    });
    const response = await POST(
      new Request(origin + MENU_IMPORT_UPLOAD_URL, {
        method: 'POST',
        headers: { origin, 'content-type': 'multipart/form-data; boundary=synthetic' },
        body,
        duplex: 'half',
      } as RequestInit)
    );
    expect(response.status).toBe(413);
    expect(response.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await response.text()).toBe(MENU_IMPORT_SIZE_MESSAGE);
    expect(cancel).toHaveBeenCalledOnce();
    expect(mocks.releaseSlot).toHaveBeenCalledOnce();
    expect(mocks.createMenuImport).not.toHaveBeenCalled();
  });

  it.each([
    new MenuExtractionError('synthetic internal detail', 'ADAPTER_UNAVAILABLE'),
    new StorageUnavailableError('disabled'),
  ])('maps extraction and storage failures to safe 503', async (error) => {
    mocks.createMenuImport.mockRejectedValueOnce(error);
    const response = await POST(multipart());
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Menu uploads are unavailable.');
  });

  it('refuses an unsupported declared type before passing any bytes on', async () => {
    const response = await POST(multipart(file(16, 'text/plain')));
    expect(response.status).toBe(415);
    expect(await response.text()).toBe('Upload a PNG, JPEG, WebP or PDF of the menu.');
    expect(mocks.createMenuImport).not.toHaveBeenCalled();
  });

  it('refuses invalid bytes even if the browser says PNG', async () => {
    const response = await POST(multipart(file(16, 'image/png', Uint8Array.of(1, 2, 3))));
    expect(response.status).toBe(415);
    expect(await response.text()).toBe('Upload a PNG, JPEG, WebP or PDF of the menu.');
    expect(mocks.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 415, outcome: 'FAILURE' })
    );
  });

  it('refuses unexpected metadata fields and the obsolete JSON body', async () => {
    const unknownMetadata = await POST(multipart(file(), { adapter: 'synthetic' }));
    expect(unknownMetadata.status).toBe(400);
    expect(mocks.createMenuImport).not.toHaveBeenCalled();

    const json = await POST(
      request(JSON.stringify({ content: 'test' }), {
        'content-type': 'application/json',
      })
    );
    expect(json.status).toBe(400);
    expect(mocks.createMenuImport).not.toHaveBeenCalled();
  });

  it('keeps support attribution on the same authenticated path', async () => {
    const support = { supportSessionId: 'support-a', platformUserId: 'platform-a' };
    mocks.resolveTenantActor.mockResolvedValue({ session: { user }, organization, support });
    const response = await POST(multipart());
    expect(response.status).toBe(200);
    expect(mocks.createTRPCContext).toHaveBeenCalledWith(expect.objectContaining({ support }));
    expect(mocks.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { ...support, actingAsTenantUserId: user.id, branchId: 'branch-a' },
      })
    );
  });

  it('validates that the admission branch is active in this business and assigned to this member', async () => {
    await POST(multipart());
    expect(mocks.branch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: {
          organizationId: 'org-a',
          active: true,
          OR: [
            { assignments: { some: { organizationId: 'org-a', userId: 'user-a' } } },
            {
              staffProfiles: {
                some: { organizationId: 'org-a', userId: 'user-a', status: 'ACTIVE' },
              },
            },
          ],
        },
      })
    );
    expect(mocks.branch.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.rateLimit.mock.invocationCallOrder[0]!
    );
  });

  it('admits a member with organization-wide restaurant configuration through an active branch', async () => {
    mocks.branch.mockResolvedValueOnce(null);
    mocks.can.mockResolvedValue(true);
    expect((await POST(multipart())).status).toBe(200);
    expect(mocks.branch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-a', active: true },
      })
    );
    expect(mocks.can).toHaveBeenCalledWith(
      user,
      'restaurant:configure',
      undefined,
      expect.anything()
    );
  });

  it.each([
    ['no actor', 401, () => mocks.resolveTenantActor.mockResolvedValue(null)],
    [
      'an inactive actor',
      403,
      () =>
        mocks.resolveTenantActor.mockResolvedValue({
          session: { user: { ...user, status: 'SUSPENDED' } },
          organization,
          support: null,
        }),
    ],
    [
      'a session from another business',
      403,
      () =>
        mocks.resolveTenantActor.mockResolvedValue({
          session: { user: { ...user, organizationId: 'org-b' } },
          organization,
          support: null,
        }),
    ],
    [
      'a session without a business',
      403,
      () =>
        mocks.resolveTenantActor.mockResolvedValue({
          session: { user: { ...user, organizationId: null } },
          organization,
          support: null,
        }),
    ],
    ['a missing capability', 403, () => mocks.can.mockResolvedValue(false)],
    [
      'a missing module',
      403,
      () =>
        mocks.createTRPCContext.mockResolvedValue({
          db,
          entitlements: { enabledModules: [], modules: [] },
          requestMeta: { ip: null },
        }),
    ],
    ['no admitted branch', 403, () => mocks.branch.mockResolvedValue(null)],
    [
      'a demo workspace',
      403,
      () =>
        mocks.resolveTenantActor.mockResolvedValue({
          session: { user },
          organization: { ...organization, isDemo: true },
          support: null,
        }),
    ],
  ] as const)('refuses %s before reading the body', async (_label, status, setup) => {
    setup();
    const body = new ReadableStream<Uint8Array>({ pull: vi.fn() }, { highWaterMark: 0 });
    const incoming = new Request(origin + MENU_IMPORT_UPLOAD_URL, {
      method: 'POST',
      headers: { origin, 'content-type': 'multipart/form-data; boundary=synthetic' },
      body,
      duplex: 'half',
    } as RequestInit);
    const response = await POST(incoming);
    expect(response.status).toBe(status);
    expect(incoming.bodyUsed).toBe(false);
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.createMenuImport).not.toHaveBeenCalled();
  });

  it('refuses a cross-origin upload before resolving the tenant or reading the body', async () => {
    const incoming = request(new FormData(), {
      origin: 'https://business-b.example.test',
      'sec-fetch-site': 'same-site',
    });
    expect((await POST(incoming)).status).toBe(403);
    expect(incoming.bodyUsed).toBe(false);
    expect(mocks.resolveTenantActor).not.toHaveBeenCalled();
    expect(mocks.createMenuImport).not.toHaveBeenCalled();
  });
});
