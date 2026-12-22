// @vitest-environment node
import { randomUUID } from 'node:crypto';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Prisma } from '@/generated/prisma/client';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import { SandboxIntegrator } from './fiscal';
import { enqueueFiscalDocument, processNextFiscalDocument } from './fiscal-store';

const url = process.env.TEST_DATABASE_URL;
const now = new Date('2028-02-29T23:59:59.123Z');
const actorId = 'synthetic-actor';
let scoped: typeof import('@/lib/tenancy/scoped-db');

async function seed(
  mode: 'OFF' | 'SANDBOX' | null = 'SANDBOX',
  maxAttempts = 10,
  baseRetrySeconds = 1
) {
  const organizationId = `fiscal_${randomUUID()}`;
  await scoped.withPlatformDb((db) =>
    db.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: 'Synthetic fiscal test',
        displayName: 'Synthetic fiscal test',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        deploymentMode: 'SHARED',
      },
    })
  );

  return scoped.withTenantDb(organizationId, async (db) => {
    if (mode !== null) {
      await db.pharmacyFiscalConfiguration.create({
        data: {
          organizationId,
          integratorMode: mode,
          maxAttempts,
          baseRetrySeconds,
          updatedByActorId: actorId,
        },
      });
    }
    const createBranch = (code: string) =>
      db.pharmacyBranch.create({
        data: {
          organizationId,
          code,
          name: code,
          addressLine: '1 Test Way',
          city: 'Test City',
          provinceCode: 'PB',
        },
      });
    const first = await createBranch('TEST-A');
    const second = await createBranch('TEST-B');
    return { organizationId, branchId: first.id, siblingBranchId: second.id };
  });
}

type Fixture = Awaited<ReturnType<typeof seed>>;

function invoice(
  { organizationId, branchId }: Pick<Fixture, 'organizationId' | 'branchId'>,
  localReference: string,
  at = now
) {
  return {
    organizationId,
    branchId,
    localReference,
    now: at,
    actorId,
    kind: 'INVOICE' as const,
    payload: { lines: [], netMinor: 0, adjustmentMinor: -1 },
    payloadHash: 'synthetic-hash',
  };
}

async function enqueue(input: Parameters<typeof enqueueFiscalDocument>[1]) {
  const result = await scoped.withTenantDb(input.organizationId, (db) =>
    enqueueFiscalDocument(db, input)
  );
  if (!result.enabled) throw new Error('Expected a sandbox fiscal configuration');
  return result.documentId;
}

function processQueue(scope: Pick<Fixture, 'organizationId' | 'branchId'>, at = now) {
  return scoped.withTenantDb(scope.organizationId, (db) =>
    processNextFiscalDocument(db, { ...scope, now: at })
  );
}

function readDocument(organizationId: string, id: string) {
  return scoped.withTenantDb(organizationId, (db) =>
    db.pharmacyFiscalDocument.findFirstOrThrow({ where: { id } })
  );
}

describe.skipIf(!url)('fiscal store on migrated PostgreSQL', { timeout: 30_000 }, () => {
  let whitespaceFixture: Fixture;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    scoped = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    whitespaceFixture = await seed();
  }, 60_000);

  afterEach(() => vi.restoreAllMocks());

  it.each([null, 'OFF'] as const)(
    'leaves documents and events empty when configuration is %s',
    async (mode) => {
      const scope = await seed(mode);
      await scoped.withTenantDb(scope.organizationId, async (db) => {
        await expect(enqueueFiscalDocument(db, invoice(scope, 'SYN-disabled'))).resolves.toEqual({
          enabled: false,
        });
        await expect(processNextFiscalDocument(db, { ...scope, now })).resolves.toBe('IDLE');
        expect(await db.pharmacyFiscalDocument.count()).toBe(0);
        expect(await db.pharmacyFiscalDocumentEvent.count()).toBe(0);
      });
    }
  );

  it('persists the exact payload, timestamps and lifecycle for the oldest due item', async () => {
    const scope = await seed();
    const older = invoice(scope, 'SYN-older', new Date(now.getTime() - 1));
    const olderId = await enqueue(older);
    const atBoundaryId = await enqueue(invoice(scope, 'SYN-boundary'));
    const futureId = await enqueue(invoice(scope, 'SYN-future', new Date(now.getTime() + 1)));

    expect(await readDocument(scope.organizationId, olderId)).toMatchObject({
      status: 'QUEUED',
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      attempts: 0,
      maxAttempts: 10,
      payload: older.payload,
      payloadHash: older.payloadHash,
      createdByActorId: actorId,
      nextAttemptAt: older.now,
      retentionUntil: new Date('2034-03-01T23:59:59.122Z'),
    });
    await expect(processQueue(scope)).resolves.toBe('PROCESSED');
    expect(await readDocument(scope.organizationId, olderId)).toMatchObject({
      status: 'ACCEPTED',
      attempts: 1,
      localReference: 'SYN-older',
      externalReference: 'SANDBOX-SYN-older',
      externalQr: null,
      nextAttemptAt: null,
      submittedAt: now,
      acceptedAt: now,
      rejectedAt: null,
    });
    expect(await readDocument(scope.organizationId, atBoundaryId)).toMatchObject({
      status: 'QUEUED',
      attempts: 0,
    });

    await expect(processQueue(scope)).resolves.toBe('PROCESSED');
    expect(await readDocument(scope.organizationId, atBoundaryId)).toMatchObject({
      status: 'ACCEPTED',
      attempts: 1,
    });
    await expect(processQueue(scope)).resolves.toBe('IDLE');
    expect(await readDocument(scope.organizationId, futureId)).toMatchObject({
      status: 'QUEUED',
      attempts: 0,
    });

    const events = await scoped.withTenantDb(scope.organizationId, (db) =>
      db.pharmacyFiscalDocumentEvent.findMany({
        where: { documentId: olderId },
        orderBy: [{ occurredAt: 'asc' }, { toStatus: 'asc' }],
        select: { fromStatus: true, toStatus: true, attempt: true, occurredAt: true },
      })
    );
    expect(events).toEqual([
      { fromStatus: null, toStatus: 'QUEUED', attempt: 0, occurredAt: older.now },
      { fromStatus: 'QUEUED', toStatus: 'SUBMITTING', attempt: 1, occurredAt: now },
      { fromStatus: 'SUBMITTING', toStatus: 'ACCEPTED', attempt: 1, occurredAt: now },
    ]);
  });

  it('treats a null retry date as due and uses the id for equal creation times', async () => {
    const scope = await seed();
    await scoped.withTenantDb(scope.organizationId, async (db) => {
      for (const id of ['test-z', 'test-a']) {
        await db.pharmacyFiscalDocument.create({
          data: {
            id: `${scope.organizationId}-${id}`,
            organizationId: scope.organizationId,
            branchId: scope.branchId,
            kind: 'INVOICE',
            localReference: id,
            integratorMode: 'SANDBOX',
            payload: {},
            payloadHash: 'synthetic-hash',
            maxAttempts: 1,
            createdByActorId: actorId,
            createdAt: now,
            retentionUntil: new Date('2034-03-01T23:59:59.123Z'),
            nextAttemptAt: null,
          },
        });
      }
    });

    await expect(processQueue(scope)).resolves.toBe('PROCESSED');
    expect(
      await readDocument(scope.organizationId, `${scope.organizationId}-test-a`)
    ).toMatchObject({
      status: 'ACCEPTED',
      attempts: 1,
    });
    expect(
      await readDocument(scope.organizationId, `${scope.organizationId}-test-z`)
    ).toMatchObject({
      status: 'QUEUED',
      attempts: 0,
    });
  });

  it('leaves a sibling branch and another business untouched', async () => {
    const scope = await seed();
    const other = await seed();
    const sibling = { ...scope, branchId: scope.siblingBranchId };
    const siblingId = await enqueue(invoice(sibling, 'SYN-sibling'));
    const otherId = await enqueue(invoice(other, 'SYN-other'));

    await expect(processQueue(scope)).resolves.toBe('IDLE');
    expect(await readDocument(scope.organizationId, siblingId)).toMatchObject({
      status: 'QUEUED',
      attempts: 0,
    });
    expect(await readDocument(other.organizationId, otherId)).toMatchObject({
      status: 'QUEUED',
      attempts: 0,
    });
    await expect(
      scoped.withTenantDb(scope.organizationId, (db) =>
        processNextFiscalDocument(db, { ...other, now })
      )
    ).resolves.toBe('IDLE');
    await expect(processQueue(sibling)).resolves.toBe('PROCESSED');
    await expect(processQueue(other)).resolves.toBe('PROCESSED');
  });

  it('links a note to its original invoice but refuses invalid original documents', async () => {
    const scope = await seed();
    const other = await seed();
    const originalDocumentId = await enqueue(invoice(scope, 'SYN-original'));
    const siblingId = await enqueue(
      invoice({ ...scope, branchId: scope.siblingBranchId }, 'SYN-sibling')
    );
    const otherId = await enqueue(invoice(other, 'SYN-other'));
    const note = { ...invoice(scope, 'SYN-note'), kind: 'CREDIT_NOTE' as const };
    const noteId = await enqueue({ ...note, originalDocumentId });

    expect(await readDocument(scope.organizationId, noteId)).toMatchObject({
      kind: 'CREDIT_NOTE',
      originalDocumentId,
      status: 'QUEUED',
    });
    for (const invalidId of [randomUUID(), siblingId, otherId, noteId]) {
      await expect(
        enqueue({
          ...note,
          kind: 'DEBIT_NOTE',
          localReference: 'SYN-invalid',
          originalDocumentId: invalidId,
        })
      ).rejects.toThrow(/must link to an original invoice/);
    }
    const submit = vi.spyOn(SandboxIntegrator.prototype, 'submit');
    await expect(processQueue(scope)).resolves.toBe('PROCESSED');
    await expect(processQueue(scope)).resolves.toBe('PROCESSED');
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'CREDIT_NOTE',
        localReference: 'SYN-note',
        originalLocalReference: 'SYN-original',
      })
    );
  });

  it('stores a whitespace-only invoice original as absent', async () => {
    const scope = whitespaceFixture;
    const id = await enqueue({ ...invoice(scope, 'SYN-blank-original'), originalDocumentId: '  ' });
    expect(await readDocument(scope.organizationId, id)).toMatchObject({
      kind: 'INVOICE',
      originalDocumentId: null,
    });
  });

  it('resubmits the same invoice after losing the sandbox acknowledgment', async () => {
    const scope = await seed('SANDBOX', 2, 1);
    const input = invoice(scope, 'SYN-lost-ack');
    const id = await enqueue(input);
    const { localReference, kind, payload, payloadHash } = input;
    const submission = { localReference, kind, originalLocalReference: null, payload, payloadHash };
    const due = new Date(now.getTime() + 1_000);
    const lostAck = 'Synthetic acknowledgment lost';

    // Let the sandbox record both requests, but lose the first response on its way back.
    const sandbox = new SandboxIntegrator();
    const submit = sandbox.submit.bind(sandbox);
    vi.spyOn(SandboxIntegrator.prototype, 'submit')
      .mockImplementation(submit)
      .mockImplementationOnce(async (document) => {
        await submit(document);
        throw new Error(lostAck);
      });

    await expect(processQueue(scope)).resolves.toBe('PROCESSED');
    expect(await readDocument(scope.organizationId, id)).toMatchObject({
      status: 'QUEUED',
      attempts: 1,
      nextAttemptAt: due,
      lastError: lostAck,
      externalReference: null,
      acceptedAt: null,
    });
    await expect(processQueue(scope, new Date(due.getTime() - 1))).resolves.toBe('IDLE');
    expect(sandbox.submissions).toStrictEqual([submission]);

    await expect(processQueue(scope, due)).resolves.toBe('PROCESSED');
    await expect(processQueue(scope, new Date(due.getTime() + 2_000))).resolves.toBe('IDLE');
    expect(sandbox.submissions).toStrictEqual([submission, submission]);

    await scoped.withTenantDb(scope.organizationId, async (db) => {
      expect(await db.pharmacyFiscalDocument.findMany()).toMatchObject([
        {
          id,
          localReference,
          payload,
          payloadHash,
          status: 'ACCEPTED',
          attempts: 2,
          acceptedAt: due,
          externalReference: `SANDBOX-${localReference}`,
          lastError: null,
          nextAttemptAt: null,
        },
      ]);
      const events = await db.pharmacyFiscalDocumentEvent.findMany({
        orderBy: [{ attempt: 'asc' }, { fromStatus: 'asc' }],
      });
      const first = { documentId: id, attempt: 1, occurredAt: now };
      const retry = { documentId: id, attempt: 2, occurredAt: due };
      expect(events).toMatchObject([
        { documentId: id, attempt: 0, fromStatus: null, toStatus: 'QUEUED', occurredAt: now },
        { ...first, fromStatus: 'QUEUED', toStatus: 'SUBMITTING', detail: null },
        { ...first, fromStatus: 'SUBMITTING', toStatus: 'QUEUED', detail: lostAck },
        { ...retry, fromStatus: 'QUEUED', toStatus: 'SUBMITTING', detail: null },
        { ...retry, fromStatus: 'SUBMITTING', toStatus: 'ACCEPTED', detail: null },
      ]);
    });
  });

  it.each([
    ['missed update', 'Fiscal settlement was not recorded.'],
    ['event failure', 'Synthetic event write failed'],
  ])('rolls back a sandbox acceptance on a local %s', async (failure, message) => {
    const scope = await seed('SANDBOX', 1);
    const id = await enqueue(invoice(scope, 'SYN-local-ack'));
    const submit = vi.spyOn(SandboxIntegrator.prototype, 'submit');

    await expect(
      scoped.withTenantDb(scope.organizationId, (db) => {
        // Keep the real tenant transaction and interrupt only the acceptance write.
        const interrupted = new Proxy(db, {
          get(target, key, receiver) {
            if (key === '$transaction') {
              return (work: (tx: typeof db) => Promise<boolean>) =>
                target.$transaction(() => work(receiver));
            }
            if (key === '$executeRaw') {
              return async (sql: Prisma.Sql) => {
                if (sql.values.includes('ACCEPTED')) {
                  if (failure === 'missed update' && sql.sql.includes('UPDATE')) return 0;
                  if (failure === 'event failure' && sql.sql.includes('INSERT')) {
                    throw new Error(message);
                  }
                }
                return target.$executeRaw(sql);
              };
            }
            return Reflect.get(target, key, receiver);
          },
        });
        return processNextFiscalDocument(interrupted, { ...scope, now });
      })
    ).rejects.toThrow(message);

    expect(submit).toHaveBeenCalledOnce();
    expect(await readDocument(scope.organizationId, id)).toMatchObject({
      status: 'QUEUED',
      attempts: 0,
      nextAttemptAt: now,
      externalReference: null,
      acceptedAt: null,
      lastError: null,
    });
    const events = await scoped.withTenantDb(scope.organizationId, (db) =>
      db.pharmacyFiscalDocumentEvent.findMany({ where: { documentId: id } })
    );
    expect(events).toMatchObject([{ fromStatus: null, toStatus: 'QUEUED', attempt: 0 }]);

    await expect(processQueue(scope)).resolves.toBe('PROCESSED');
    expect(await readDocument(scope.organizationId, id)).toMatchObject({
      status: 'ACCEPTED',
      attempts: 1,
      externalReference: 'SANDBOX-SYN-local-ack',
    });
  });

  it('holds a retry until the exact due millisecond, then exhausts its budget', async () => {
    const scope = await seed('SANDBOX', 2, 1);
    const id = await enqueue(invoice(scope, 'SYN-retry'));
    const submit = vi
      .spyOn(SandboxIntegrator.prototype, 'submit')
      .mockRejectedValue(new Error('Synthetic outage'));
    const due = new Date(now.getTime() + 1_000);

    await expect(processQueue(scope)).resolves.toBe('PROCESSED');
    expect(await readDocument(scope.organizationId, id)).toMatchObject({
      status: 'QUEUED',
      attempts: 1,
      nextAttemptAt: due,
      lastError: 'Synthetic outage',
    });
    await expect(processQueue(scope, new Date(due.getTime() - 1))).resolves.toBe('IDLE');
    expect(submit).toHaveBeenCalledTimes(1);
    await expect(processQueue(scope, due)).resolves.toBe('PROCESSED');
    expect(await readDocument(scope.organizationId, id)).toMatchObject({
      status: 'DEAD',
      attempts: 2,
      nextAttemptAt: null,
      lastError: 'Synthetic outage',
    });
    await expect(processQueue(scope, due)).resolves.toBe('IDLE');
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it.each([
    [0, 1],
    [-1, 1],
    [11, 1],
    [1, 0],
    [1, -1],
    [1, 3601],
  ])(
    'rejects retry configuration outside the allowed range (%i attempts, %i seconds)',
    async (attempts, seconds) => {
      await expect(seed('SANDBOX', attempts, seconds)).rejects.toThrow(/retry_check/);
    }
  );

  it('accepts one attempt and a maximum retry base of 3600 seconds', async () => {
    const scope = await seed('SANDBOX', 1, 3600);
    const id = await enqueue(invoice(scope, 'SYN-single'));
    vi.spyOn(SandboxIntegrator.prototype, 'submit').mockRejectedValueOnce(
      new Error('Synthetic outage')
    );

    await expect(processQueue(scope)).resolves.toBe('PROCESSED');
    expect(await readDocument(scope.organizationId, id)).toMatchObject({
      status: 'DEAD',
      maxAttempts: 1,
      attempts: 1,
      nextAttemptAt: null,
    });
  });
});
