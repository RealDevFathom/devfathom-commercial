import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  activeCutover,
  cutOver,
  cutoverHistory,
  cutoverWindowTransactionCount,
  receiptSequenceOwner,
  recordLegacyArchive,
  rollBack,
} from './cutover';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;
const run = randomUUID();
const orgA = `pack2-a-${run}`;
const orgB = `pack2-b-${run}`;
const actorId = 'synthetic-migration-actor';
const start = new Date('2026-09-10T00:00:00.000Z');
const deadline = new Date('2026-09-10T00:00:01.000Z');
const offset = (milliseconds: number) => new Date(start.getTime() + milliseconds);

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

async function branch(organizationId = orgA) {
  const branchId = `pack2-branch-${randomUUID()}`;
  await withTenantDb(organizationId, (db) =>
    db.pharmacyBranch.create({
      data: {
        id: branchId,
        organizationId,
        code: branchId,
        name: 'Synthetic branch',
        addressLine: '1 Test Road',
        city: 'Test City',
        provinceCode: 'PB',
      },
    })
  );
  return { organizationId, branchId, actorId };
}

type Scope = Awaited<ReturnType<typeof branch>>;

function inScope<T>(scope: Scope, work: (db: ScopedDb) => Promise<T>) {
  return withTenantDb(scope.organizationId, work);
}

const archiveInput = (bytes: Uint8Array | string) => ({
  label: 'Synthetic legacy archive',
  storageLocation: '/synthetic/legacy.bak',
  bytes,
});

function archiveFor(scope: Scope, bytes: Uint8Array | string = scope.branchId) {
  return inScope(scope, (db) => recordLegacyArchive(db, scope, archiveInput(bytes)));
}

const cutoverInput = (legacyArchiveId: string) => ({
  legacyArchiveId,
  effectiveAt: start,
  rollbackDeadline: deadline,
  reason: 'Synthetic go-live',
});

async function startCutover(scope: Scope) {
  const archive = await archiveFor(scope);
  return inScope(scope, (db) => cutOver(db, scope, cutoverInput(archive.id)));
}

function addSale(scope: Scope, createdAt: Date, receiptNumber: number) {
  return inScope(scope, (db) =>
    db.pharmacySale.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        status: 'COMPLETED',
        createdByUserId: actorId,
        receiptNumber,
        businessDate: start,
        completedAt: createdAt,
        createdAt,
      },
    })
  );
}

describeWithDatabase('cutover against restricted PostgreSQL', () => {
  beforeAll(async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
    const url = new URL(databaseUrl);
    const queryOverrides = [...url.searchParams.keys()].some((key) =>
      ['host', 'hostaddr', 'port', 'dbname', 'db', 'database'].includes(key.toLowerCase())
    );
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      !/(^|[_-])(test|e2e|tmp|disposable)([_-]|$)/.test(
        decodeURIComponent(url.pathname.slice(1))
      ) ||
      queryOverrides
    ) {
      throw new Error('Cutover tests require a disposable local PostgreSQL database.');
    }
    process.env.DATABASE_URL = databaseUrl;
    const scopedDb = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scopedDb.withTenantDb;
    await assertRlsEnforcingRole(scopedDb.withPlatformDb);
    await scopedDb.withPlatformDb((db) =>
      db.organization.createMany({
        data: [orgA, orgB].map((id) => ({
          id,
          slug: id,
          legalName: 'Synthetic Migration Pharmacy',
          displayName: 'Synthetic Pharmacy',
          status: 'ACTIVE',
          deploymentMode: 'SHARED',
        })),
      })
    );
  }, 30_000);

  it('deduplicates identical bytes within one business but not across businesses', async () => {
    const primary = await branch();
    const sibling = await branch();
    const other = await branch(orgB);
    const first = await archiveFor(primary, 'é');
    const repeated = await inScope(sibling, (db) =>
      recordLegacyArchive(db, sibling, {
        ...archiveInput(Buffer.from('é')),
        label: 'Not a new archive',
        storageLocation: '/synthetic/other.bak',
      })
    );
    const separate = await archiveFor(other, 'é');
    expect(first).toMatchObject({
      organizationId: primary.organizationId,
      branchId: primary.branchId,
      archivedByActorId: actorId,
      byteSize: BigInt(2),
      label: 'Synthetic legacy archive',
      storageLocation: '/synthetic/legacy.bak',
    });
    expect(repeated).toEqual(first);
    expect(separate).toMatchObject({
      organizationId: orgB,
      branchId: other.branchId,
      contentHash: first.contentHash,
    });
    expect(separate.id).not.toBe(first.id);
    expect(
      await inScope(other, (db) => db.pharmacyLegacyArchive.findUnique({ where: { id: first.id } }))
    ).toBeNull();
  });

  it('stores a zero-byte archive reference and refuses a blank label or storage location', async () => {
    const scope = await branch();
    const empty = await archiveFor(scope, '');
    expect(empty.byteSize).toBe(BigInt(0));
    for (const field of ['label', 'storageLocation'] as const) {
      await expect(
        inScope(scope, (db) =>
          recordLegacyArchive(db, scope, {
            ...archiveInput(scope.branchId),
            [field]: '  ',
          })
        )
      ).rejects.toThrow(/pharmacy_legacy_archives_location_check/);
    }
    expect(
      await inScope(scope, (db) =>
        db.pharmacyLegacyArchive.count({ where: { branchId: scope.branchId } })
      )
    ).toBe(1);
  });

  it.each(['missing', 'blank', 'wrong branch', 'wrong business'] as const)(
    'refuses an archive that is %s without switching ownership',
    async (kind) => {
      const scope = await branch();
      const archiveId =
        kind === 'missing'
          ? 'missing-synthetic-archive'
          : kind === 'blank'
            ? ''
            : (await archiveFor(await branch(kind === 'wrong branch' ? orgA : orgB))).id;
      await expect(
        inScope(scope, (db) => cutOver(db, scope, cutoverInput(archiveId)))
      ).rejects.toMatchObject({ reason: 'ARCHIVE_REQUIRED' });
      await inScope(scope, async (db) => {
        expect(await cutoverHistory(db, scope)).toEqual([]);
        expect(await activeCutover(db, scope)).toBeNull();
        expect(await receiptSequenceOwner(db, scope)).toBe('LEGACY');
      });
    }
  );

  it('takes ownership for the minimum positive window, refuses repeat cutover, and accepts rollback at the deadline', async () => {
    const scope = await branch();
    const archive = await archiveFor(scope);
    const input = { ...cutoverInput(archive.id), rollbackDeadline: offset(1) };
    const cutoff = await inScope(scope, (db) => cutOver(db, scope, input));
    expect(cutoff).toMatchObject({
      kind: 'CUTOVER',
      sequenceOwner: 'DEVFATHOM',
      effectiveAt: start,
      rollbackDeadline: offset(1),
      reason: input.reason,
      actorId,
      legacyArchiveId: archive.id,
      cutoverEventId: null,
    });
    expect(await inScope(scope, (db) => activeCutover(db, scope))).toEqual(cutoff);
    expect(await inScope(scope, (db) => receiptSequenceOwner(db, scope))).toBe('DEVFATHOM');
    await expect(inScope(scope, (db) => cutOver(db, scope, input))).rejects.toMatchObject({
      reason: 'ALREADY_CUT_OVER',
    });
    const rollback = await inScope(scope, (db) =>
      rollBack(db, scope, { at: offset(1), reason: 'Synthetic rollback' })
    );
    expect(rollback).toMatchObject({
      kind: 'ROLLBACK',
      sequenceOwner: 'LEGACY',
      effectiveAt: offset(1),
      rollbackDeadline: null,
      reason: 'Synthetic rollback',
      cutoverEventId: cutoff.id,
      actorId,
      legacyArchiveId: archive.id,
    });
    expect(await inScope(scope, (db) => cutoverHistory(db, scope))).toEqual([cutoff, rollback]);
    expect(await inScope(scope, (db) => activeCutover(db, scope))).toBeNull();
    expect(await inScope(scope, (db) => receiptSequenceOwner(db, scope))).toBe('LEGACY');
    await expect(
      inScope(scope, (db) => rollBack(db, scope, { at: offset(1), reason: 'Synthetic retry' }))
    ).rejects.toMatchObject({ reason: 'NOT_CUT_OVER' });

    const next = await inScope(scope, (db) =>
      cutOver(db, scope, {
        ...input,
        effectiveAt: offset(2),
        rollbackDeadline: offset(3),
      })
    );
    expect(await inScope(scope, (db) => cutoverHistory(db, scope))).toEqual([
      cutoff,
      rollback,
      next,
    ]);
    expect(await inScope(scope, (db) => activeCutover(db, scope))).toEqual(next);
  });

  it('refuses rollback without a cutover and one millisecond after the deadline', async () => {
    const scope = await branch();
    const rollback = { at: offset(1_001), reason: 'Synthetic rollback' };
    await expect(inScope(scope, (db) => rollBack(db, scope, rollback))).rejects.toMatchObject({
      reason: 'NOT_CUT_OVER',
    });
    const cutoff = await startCutover(scope);
    await expect(inScope(scope, (db) => rollBack(db, scope, rollback))).rejects.toMatchObject({
      reason: 'ROLLBACK_WINDOW_EXPIRED',
    });
    expect(await inScope(scope, (db) => cutoverHistory(db, scope))).toEqual([cutoff]);
  });

  it('refuses missing, empty, rollback, sibling branch and other-business cutover IDs', async () => {
    const scope = await branch();
    const sibling = await branch();
    const other = await branch(orgB);
    const ownCutover = await startCutover(scope);
    const siblingCutover = await startCutover(sibling);
    const otherCutover = await startCutover(other);
    const rollback = await inScope(scope, (db) =>
      rollBack(db, scope, { at: deadline, reason: 'Synthetic rollback' })
    );

    for (const id of [
      '',
      'missing-synthetic-cutover',
      rollback.id,
      siblingCutover.id,
      otherCutover.id,
    ]) {
      await expect(
        inScope(scope, (db) => cutoverWindowTransactionCount(db, scope, id))
      ).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    }
    expect(await inScope(sibling, (db) => cutoverHistory(db, sibling))).toEqual([siblingCutover]);
    expect(await inScope(other, (db) => cutoverHistory(db, other))).toEqual([otherCutover]);
    expect(
      await inScope(scope, (db) =>
        db.pharmacyCutoverEvent.findUnique({ where: { id: otherCutover.id } })
      )
    ).toBeNull();
    expect(
      await inScope(scope, (db) => cutoverWindowTransactionCount(db, scope, ownCutover.id))
    ).toBe(0);
  });

  it('counts both endpoints, excludes other branches and businesses, and leaves receipts unchanged', async () => {
    const scope = await branch();
    const sibling = await branch();
    const other = await branch(orgB);
    const cutoff = await startCutover(scope);
    await addSale(scope, offset(-1), 1);
    await addSale(scope, start, 2);
    await addSale(scope, deadline, 3);
    await addSale(sibling, start, 41);
    await addSale(other, start, 42);
    expect(await inScope(scope, (db) => cutoverWindowTransactionCount(db, scope, cutoff.id))).toBe(
      2
    );
    await inScope(scope, (db) =>
      rollBack(db, scope, { at: deadline, reason: 'Synthetic rollback' })
    );
    await addSale(scope, offset(1_001), 4);
    expect(await inScope(scope, (db) => cutoverWindowTransactionCount(db, scope, cutoff.id))).toBe(
      2
    );
    const receipts = await inScope(scope, (db) =>
      db.pharmacySale.findMany({
        where: { organizationId: scope.organizationId, branchId: scope.branchId },
        orderBy: { receiptNumber: 'asc' },
        select: { receiptNumber: true, status: true },
      })
    );
    expect(receipts).toEqual(
      [1, 2, 3, 4].map((receiptNumber) => ({ receiptNumber, status: 'COMPLETED' }))
    );
  });

  it('uses the recorded deadline even for a long window, and requires audit evidence', async () => {
    const scope = await branch();
    const archive = await archiveFor(scope);
    const end = new Date('9999-12-31T23:59:59.999Z');
    const input = { ...cutoverInput(archive.id), rollbackDeadline: end };
    await expect(
      inScope(scope, (db) => cutOver(db, { ...scope, actorId: '' }, input))
    ).rejects.toThrow(/pharmacy_cutover_events_evidence_check/);
    await expect(
      inScope(scope, (db) => cutOver(db, scope, { ...input, reason: ' ' }))
    ).rejects.toThrow(/pharmacy_cutover_events_evidence_check/);
    expect(await inScope(scope, (db) => cutoverHistory(db, scope))).toEqual([]);

    const cutoff = await inScope(scope, (db) => cutOver(db, scope, input));
    expect(cutoff.rollbackDeadline).toEqual(end);
    await expect(
      inScope(scope, (db) => rollBack(db, scope, { at: end, reason: '' }))
    ).rejects.toThrow(/pharmacy_cutover_events_evidence_check/);
    expect(await inScope(scope, (db) => cutoverHistory(db, scope))).toEqual([cutoff]);
    const rollback = await inScope(scope, (db) =>
      rollBack(db, scope, { at: end, reason: 'Synthetic rollback' })
    );
    expect(rollback).toMatchObject({ effectiveAt: end, cutoverEventId: cutoff.id });
  });

  // rollBack checks the upper endpoint only, so it can persist a rollback that sorts before its cutover.
  it.fails('refuses a rollback one millisecond before its cutover', async () => {
    const scope = await branch();
    await startCutover(scope);
    await expect(
      inScope(scope, (db) => rollBack(db, scope, { at: offset(-1), reason: 'Synthetic rollback' }))
    ).rejects.toMatchObject({ name: 'PharmacyCutoverError' });
  });

  // The active-window count has no upper bound, despite the documented "to now" cutoff.
  it.fails('excludes future-dated sales from an open cutover window', async () => {
    const scope = await branch();
    const cutoff = await startCutover(scope);
    await addSale(scope, start, 1);
    await addSale(scope, offset(2), 2);
    vi.setSystemTime(offset(1));
    try {
      const count = await inScope(scope, (db) =>
        cutoverWindowTransactionCount(db, scope, cutoff.id)
      );
      expect(count).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
