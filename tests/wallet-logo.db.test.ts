import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';
import { walletCardsRouter } from '@/server/routers/wallet-cards';
import type { TRPCContext } from '@/server/trpc';
import { createTenantDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { claimUploadReference, registerUpload } from '@/lib/uploads/registry';
import { walletLogo } from '@/lib/wallet/logo';
vi.mock('@/server/audit', () => ({
  isAuditExcludedPath: () => true,
  recordTrpcAudit: vi.fn(),
  annotateAudit: vi.fn(),
}));
vi.mock('@/lib/abac', async (orig) => ({
  ...(await orig<typeof import('@/lib/abac')>()),
  can: async () => true,
}));
const runtime = process.env.M8_TEST_RUNTIME_DATABASE_URL;
it.skipIf(!runtime)(
  'saves a re-encoded logo through walletCards.save under its business and uploader, refusing cross-business reads',
  async () => {
    assertDisposableRlsDatabase(runtime!);
    const dir = await mkdtemp(join(tmpdir(), 'wallet-logo-'));
    vi.stubEnv('STORAGE_ADAPTER', 'local');
    vi.stubEnv('LOCAL_UPLOADS_DIR', dir);
    const id = randomUUID(),
      userId = randomUUID(),
      db = createTenantDb(id);
    try {
      const caller = walletCardsRouter.createCaller({
        db,
        organization: { id, vertical: 'PHARMACY' },
        session: { user: { id: userId, organizationId: id, role: 'ADMIN', status: 'ACTIVE' } },
        entitlements: { organizationId: id, enabledModules: ['pharmacy-crm'] },
        support: null,
        audit: { detail: {} },
        requestMeta: { ip: null, userAgent: null },
      } as unknown as TRPCContext);
      const design = {
        programDisplayName: 'Fixture',
        foregroundColor: '#ffffff',
        backgroundColor: '#112233',
        enabled: true,
      };
      const logo = await readFile('public/favicon.png');
      await caller.save({ ...design, logo: logo.toString('base64') });
      const saved = await db.walletTenantConfig.findUniqueOrThrow({
        where: { organizationId: id },
      });
      expect(saved.logoPng).toBeNull();
      expect(saved.logoFileId).toMatch(/-wallet\.png$/);
      expect(await db.uploadedFile.findFirst()).toMatchObject({
        uploadedById: userId,
        ownerType: 'WALLET_LOGO',
        ownerId: id,
        name: saved.logoFileId,
      });
      // Adding wallet ownership must preserve the shared uploads already in use.
      for (const type of [
        'CLIENT_LOGO',
        'CHAT_ATTACHMENT',
        'PHARMACY_LICENCE_EVIDENCE',
        'PHARMACY_COVERAGE_ROSTER',
      ] as const) {
        const name = randomUUID() + '.png';
        await registerUpload(db, { name, uploadedById: userId });
        await claimUploadReference(db, {
          ref: '/api/files/' + name,
          userId,
          owner: { type, id: randomUUID() },
        });
        expect(await db.uploadedFile.findFirst({ where: { name } })).toMatchObject({
          ownerType: type,
        });
      }
      const bytes = await walletLogo(db, id, saved);
      expect(bytes?.subarray(0, 8)).toEqual(logo.subarray(0, 8));
      const other = randomUUID();
      expect(await withTenantDb(other, (tx) => walletLogo(tx, other, saved))).toBeNull();
      await expect(
        caller.save({ ...design, logo: Buffer.from('bad image').toString('base64') })
      ).rejects.toThrow(/PNG/);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { force: true, recursive: true });
    }
  }
);
