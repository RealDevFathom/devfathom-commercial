// @vitest-environment node
import { chromium, type Browser, type Page } from '@playwright/test';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/files/[name]/route';
import { POST } from '@/app/api/upload/route';
import type { SendAttachmentInput } from '@/lib/chat/contract';
import { uploadAttachment } from '@/lib/chat/upload-client';
import { chatRouter } from '@/server/routers/chat';
import { router, type TRPCContext } from '@/server/trpc';

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  tenant: vi.fn(),
  put: vi.fn(),
  get: vi.fn(),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.actor }));
vi.mock('@/lib/tenancy/scoped-db', () => ({ withTenantDb: mocks.tenant }));
vi.mock('@/lib/storage', async (load) => ({
  ...(await load<typeof import('@/lib/storage')>()),
  putUpload: mocks.put,
  getUpload: mocks.get,
}));
vi.mock('@/server/audit', () => ({ isAuditExcludedPath: () => true }));
vi.mock('@/lib/realtime-emit', () => ({ emitToChannel: vi.fn() }));

const appRouter = router({ chat: chatRouter });
let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
});
afterAll(async () => browser?.close());

function tenantFixture() {
  const registrations = new Map<
    string,
    {
      id: string;
      uploadedById: string;
      ownerType: string | null;
      ownerId: string | null;
    }
  >();
  const attachments = new Map<string, { id: string; channelId: string }>();
  const db = {
    branchRegulatoryProfile: { findFirst: () => null },
    restaurantSopEvidence: { findFirst: () => null },
    uploadedFile: {
      create: ({ data }: { data: { name: string; uploadedById: string } }) => {
        registrations.set(data.name, {
          id: data.name,
          uploadedById: data.uploadedById,
          ownerType: null,
          ownerId: null,
        });
      },
      findFirst: ({ where }: { where: { name: string } }) => registrations.get(where.name),
      updateMany: ({
        where,
        data,
      }: {
        where: { id: string };
        data: { ownerId: string; ownerType: string };
      }) => {
        const upload = registrations.get(where.id);
        if (!upload || upload.ownerId !== null) return { count: 0 };
        Object.assign(upload, data);
        return { count: 1 };
      },
    },
    messageAttachment: {
      findFirst: ({ where }: { where: { url: string; id?: string } }) => {
        const attachment = attachments.get(where.url);
        return attachment && (!where.id || where.id === attachment.id)
          ? { message: { channelId: attachment.channelId } }
          : null;
      },
    },
    channelMember: {
      findUnique: ({
        where,
      }: {
        where: { channelId_userId: { channelId: string; userId: string } };
      }) =>
        where.channelId_userId.channelId === 'chat' &&
        ['sender', 'member'].includes(where.channelId_userId.userId)
          ? { id: 'membership' }
          : null,
    },
    channel: { update: async () => ({}) },
    message: {
      create: ({
        data,
      }: {
        data: {
          senderId: string;
          channelId: string;
          attachments: { create: SendAttachmentInput[] };
        };
      }) => ({
        ...data,
        id: 'message',
        sender: { id: data.senderId, name: 'Sender' },
        createdAt: new Date(),
        attachments: data.attachments.create.map((a) => {
          const id = crypto.randomUUID();
          attachments.set(a.url, { id, channelId: data.channelId });
          return { ...a, id };
        }),
        replies: [],
        mentions: [],
        reactions: [],
        _count: { replies: 0 },
      }),
    },
  };
  return {
    ...db,
    async $transaction<T>(run: (tx: typeof db) => Promise<T>): Promise<T> {
      const previous = new Map(attachments);
      try {
        return await run(db);
      } catch (error) {
        attachments.clear();
        for (const [url, row] of previous) attachments.set(url, row);
        throw error;
      }
    },
  };
}

async function send(page: Page, attachment: SendAttachmentInput) {
  return page.evaluate(async (item) => {
    const response = await fetch('/api/trpc/chat.sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: { channelId: 'chat', attachments: [item] } }),
    });
    return { status: response.status, body: await response.json() };
  }, attachment);
}

it.each([
  { name: 'fixture.txt', type: 'text/plain', duration: null },
  { name: 'voice.webm', type: 'audio/webm;codecs=opus', duration: 1250 },
])(
  'uploads, sends and opens $name as a channel member',
  async ({ name, type, duration }) => {
    const tenants = { alpha: tenantFixture(), beta: tenantFixture() };
    const objects = new Map<string, Buffer>();
    mocks.put.mockImplementation((org, key, bytes) => objects.set(org + '/' + key, bytes));
    mocks.get.mockImplementation((org, key) => objects.get(org + '/' + key));
    mocks.tenant.mockImplementation((org: keyof typeof tenants, run) => run(tenants[org]));
    const actor = (org: string, id: string) => ({
      organization: { id: org },
      session: { user: { id, role: 'EMPLOYEE', status: 'ACTIVE' } },
    });
    mocks.actor.mockImplementation(({ request }: { request: Request }) =>
      actor(request.headers.get('x-test-org')!, request.headers.get('x-test-user')!)
    );

    async function openAs(org: keyof typeof tenants, user: string) {
      const page = await browser.newPage();
      await page.route('**/*', async (route) => {
        const incoming = route.request();
        const url = new URL(incoming.url());
        if (url.origin !== 'http://localhost') return route.abort();
        if (url.pathname === '/')
          return route.fulfill({ contentType: 'text/html', body: '<title>Chat fixture</title>' });
        const body = incoming.postDataBuffer();
        const req = new Request(url, {
          method: incoming.method(),
          body: body && Uint8Array.from(body),
          headers: { ...incoming.headers(), 'x-test-org': org, 'x-test-user': user },
        });
        let response: Response;
        if (url.pathname === '/api/upload') response = await POST(req);
        else if (url.pathname.startsWith('/api/files/'))
          response = await GET(req, {
            params: Promise.resolve({ name: url.pathname.slice('/api/files/'.length) }),
          });
        else
          response = await fetchRequestHandler({
            req,
            endpoint: '/api/trpc',
            router: appRouter,
            createContext: () =>
              ({
                ...actor(org, user),
                db: tenants[org],
                entitlements: { enabledModules: ['chat'] },
                audit: { detail: {} },
              }) as unknown as TRPCContext,
          });
        await route.fulfill({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: Buffer.from(await response.arrayBuffer()),
        });
      });
      await page.goto('http://localhost');
      return page;
    }

    const sender = await openAs('alpha', 'sender');
    const member = await openAs('alpha', 'member');
    const otherBusiness = await openAs('beta', 'sender');
    try {
      const file = await sender.evaluateHandle(
        async ({ name, type, duration }) => {
          if (!duration) return new File(['synthetic attachment'], name, { type });
          // Record a synthetic tone through the same browser API as the voice composer.
          const audio = new AudioContext();
          try {
            const source = audio.createOscillator();
            const destination = audio.createMediaStreamDestination();
            source.connect(destination);
            const recorder = new MediaRecorder(destination.stream, { mimeType: type });
            const recorded = new Promise<Blob>((resolve) => {
              recorder.ondataavailable = (event) => resolve(event.data);
            });
            await audio.resume();
            source.start();
            recorder.start();
            await new Promise((resolve) => setTimeout(resolve, duration));
            recorder.stop();
            source.stop();
            return new File([await recorded], name, { type });
          } finally {
            await audio.close();
          }
        },
        { name, type, duration }
      );
      const bytes = await file.evaluate(async (f) =>
        Array.from(new Uint8Array(await f.arrayBuffer()))
      );
      expect(bytes.length).toBeGreaterThan(0);
      const attachment = { ...(await sender.evaluate(uploadAttachment, file)), duration };
      const read = (page: Page, url: string) =>
        page.evaluate(async (ref) => {
          const result = await fetch(ref);
          return {
            status: result.status,
            bytes: Array.from(new Uint8Array(await result.arrayBuffer())),
          };
        }, url);
      expect(await read(sender, attachment.url)).toEqual({ status: 200, bytes });
      expect((await read(member, attachment.url)).status).toBe(404);
      expect((await send(member, attachment)).status).toBe(400);
      expect((await send(otherBusiness, attachment)).status).toBe(400);
      for (const url of [
        'https://example.test/file',
        ' ' + attachment.url,
        '/api/files/unregistered.txt',
      ]) {
        expect((await send(sender, { ...attachment, url })).status).toBe(400);
      }
      const sent = await send(sender, attachment);
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const [delivered] = sent.body.result.data.json.attachments;
      expect(delivered).toMatchObject({ name, type, url: attachment.url, duration });
      expect(await read(member, delivered.url)).toEqual({ status: 200, bytes });
      expect((await send(sender, { ...attachment, url: '/uploads/fixture.txt' })).status).toBe(400);
    } finally {
      await Promise.all([sender, member, otherBusiness].map((page) => page.close()));
    }
  },
  30_000
);
