import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { SandboxIntegrator } from './fiscal';
import {
  enqueueFiscalDocument,
  processNextFiscalDocument,
  receiptFiscalFields,
} from './fiscal-store';

const scope = { organizationId: 'u11-org', branchId: 'u11-branch' };
const boundary = '2027-01-01T00:00:00.000Z';
const sandbox = { integratorMode: 'SANDBOX', maxAttempts: 3, baseRetrySeconds: 60 };
const configs = [
  { label: 'missing configuration', rows: [] },
  { label: 'explicit OFF', rows: [{ ...sandbox, integratorMode: 'OFF' }] },
];

function mockDb(rows: unknown[], candidateRows: unknown[] = []) {
  const query = vi
    .fn<(sql: Prisma.Sql) => Promise<unknown[]>>()
    .mockResolvedValueOnce(rows)
    .mockResolvedValueOnce(candidateRows);
  const execute = vi.fn<(sql: Prisma.Sql) => Promise<number>>().mockResolvedValue(1);
  const transaction = vi.fn(
    async (work: (tx: { $executeRaw: typeof execute }) => Promise<unknown>) =>
      work({ $executeRaw: execute })
  );
  const db = {
    $queryRaw: query,
    $transaction: transaction,
  } as unknown as ScopedDb;

  return { db, query, execute, transaction };
}

function invoice(overrides: Partial<Parameters<typeof enqueueFiscalDocument>[1]> = {}) {
  return {
    ...scope,
    actorId: 'u11-actor',
    localReference: 'U11-INVOICE',
    kind: 'INVOICE' as const,
    payload: Object.freeze({}),
    payloadHash: 'u11-hash',
    now: new Date(boundary),
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('enqueueFiscalDocument', () => {
  it.each(configs)('does not write with $label', async ({ rows }) => {
    const { db, query, transaction } = mockDb(rows);
    const input = Object.freeze(invoice());
    const before = structuredClone(input);

    await expect(enqueueFiscalDocument(db, input)).resolves.toEqual({ enabled: false });
    expect(query.mock.calls[0]?.[0].values).toEqual([scope.organizationId]);
    expect(transaction).not.toHaveBeenCalled();
    expect(input).toStrictEqual(before);
  });

  it.each([
    {
      label: 'empty payload just before year rollover',
      now: '2026-12-31T23:59:59.999Z',
      retention: '2032-12-31T23:59:59.999Z',
      payload: {},
      saleId: null,
      originalDocumentId: undefined,
      kind: 'INVOICE',
    },
    {
      label: 'maximum safe paisa at year rollover',
      now: boundary,
      retention: '2033-01-01T00:00:00.000Z',
      payload: { totalMinor: Number.MAX_SAFE_INTEGER },
      saleId: undefined,
      originalDocumentId: null,
      kind: 'INVOICE',
    },
    {
      label: 'near-limit adjustment using the default clock',
      now: undefined,
      retention: '2033-01-01T00:00:00.000Z',
      payload: { totalMinor: Number.MAX_SAFE_INTEGER - 1 },
      saleId: 'u11-sale',
      originalDocumentId: 'u11-original',
      kind: 'DEBIT_NOTE',
    },
  ] as const)('queues $label without changing the input', async (row) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(boundary));
    const { db, execute, transaction } = mockDb([sandbox]);
    const input = Object.freeze(
      invoice({
        now: row.now === undefined ? undefined : new Date(row.now),
        payload: Object.freeze(row.payload),
        saleId: row.saleId,
        originalDocumentId: row.originalDocumentId,
        kind: row.kind,
      })
    );
    const before = structuredClone(input);
    const timestamp = new Date(row.now ?? boundary);

    const result = await enqueueFiscalDocument(db, input);

    expect(result).toEqual({ enabled: true, documentId: expect.any(String) });
    if (!result.enabled) throw new Error('Expected the sandbox to enqueue a document');
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(2);
    const [insert, event] = execute.mock.calls.map(([statement]) => statement);
    expect(insert.sql).toContain('INSERT INTO "pharmacy_fiscal_documents"');
    expect(insert.sql).toContain("'QUEUED'");
    expect(insert.values).toEqual([
      result.documentId,
      scope.organizationId,
      scope.branchId,
      row.saleId ?? null,
      row.kind,
      row.originalDocumentId ?? null,
      input.localReference,
      'SANDBOX',
      JSON.stringify(row.payload),
      input.payloadHash,
      sandbox.maxAttempts,
      timestamp,
      new Date(row.retention),
      input.actorId,
      timestamp,
      timestamp,
    ]);
    expect(event.sql).toContain("NULL,'QUEUED',0");
    expect(event.values).toEqual([
      expect.any(String),
      scope.organizationId,
      scope.branchId,
      result.documentId,
      timestamp,
    ]);
    expect(input).toStrictEqual(before);
  });
});

describe('processNextFiscalDocument', () => {
  it.each(configs)('does not look for work with $label', async ({ rows }) => {
    const { db, query, transaction } = mockDb(rows);
    const input = Object.freeze({ ...scope, now: undefined });
    const before = structuredClone(input);

    await expect(processNextFiscalDocument(db, input)).resolves.toBe('IDLE');
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0].values).toEqual([scope.organizationId]);
    expect(transaction).not.toHaveBeenCalled();
    expect(input).toStrictEqual(before);
  });

  it.each([
    { label: 'one millisecond past due', next: '2026-12-31T23:59:59.999Z', due: true },
    { label: 'the exact cutoff', next: boundary, due: true },
    { label: 'one millisecond in the future', next: '2027-01-01T00:00:00.001Z', due: false },
    { label: 'no scheduled timestamp', next: null, due: true },
    { label: 'an already claimed row', next: boundary, due: true, claimLost: true },
  ])('honors the due-work selector for $label', async ({ next, due, claimLost }) => {
    const now = new Date(boundary);
    const input = Object.freeze({ ...scope, now });
    const before = structuredClone(input);
    const row = Object.freeze({
      ...scope,
      id: 'u11-document',
      localReference: 'U11-INVOICE',
      kind: 'INVOICE',
      originalLocalReference: null,
      payload: Object.freeze({ totalMinor: Number.MAX_SAFE_INTEGER - 1 }),
      payloadHash: 'u11-hash',
      status: 'QUEUED',
      attempts: 0,
      maxAttempts: sandbox.maxAttempts,
      nextAttemptAt: next === null ? null : new Date(next),
      externalReference: null,
      externalQr: null,
      lastError: null,
    });
    const rowBefore = structuredClone(row);
    // PostgreSQL supplies the eligible rows. Verify the selector separately from the mock result.
    const { db, query, execute } = mockDb([sandbox], due ? [row] : []);
    if (claimLost) execute.mockResolvedValueOnce(0);
    const submit = vi.spyOn(SandboxIntegrator.prototype, 'submit');

    await expect(processNextFiscalDocument(db, input)).resolves.toBe(
      due && !claimLost ? 'PROCESSED' : 'IDLE'
    );

    expect(query).toHaveBeenCalledTimes(2);
    const selection = query.mock.calls[1]![0];
    expect(selection.sql).toMatch(/d\."organizationId"=\? AND d\."branchId"=\?/);
    expect(selection.sql).toMatch(
      /d\."status"='QUEUED' AND \(d\."nextAttemptAt" IS NULL OR d\."nextAttemptAt"<=\?\)/
    );
    expect(selection.values).toEqual([scope.organizationId, scope.branchId, 'SANDBOX', now]);
    if (!due || claimLost) {
      expect(execute).toHaveBeenCalledTimes(claimLost ? 1 : 0);
      expect(submit).not.toHaveBeenCalled();
    } else {
      expect(submit).toHaveBeenCalledExactlyOnceWith({
        localReference: row.localReference,
        kind: row.kind,
        originalLocalReference: null,
        payload: { totalMinor: Number.MAX_SAFE_INTEGER - 1 },
        payloadHash: row.payloadHash,
      });
      expect(execute).toHaveBeenCalledTimes(4);
      const [claim, claimedEvent, settle, settledEvent] = execute.mock.calls.map(([sql]) => sql);
      expect(claim.values.slice(0, 3)).toEqual(['SUBMITTING', 1, null]);
      expect(claimedEvent.values.slice(3)).toEqual([row.id, 'QUEUED', 'SUBMITTING', 1, null, now]);
      expect(settle.values.slice(0, 6)).toEqual([
        'ACCEPTED',
        1,
        null,
        'SANDBOX-U11-INVOICE',
        null,
        null,
      ]);
      expect(settledEvent.values.slice(3)).toEqual([
        row.id,
        'SUBMITTING',
        'ACCEPTED',
        1,
        null,
        now,
      ]);
    }
    expect(input).toStrictEqual(before);
    expect(row).toStrictEqual(rowBefore);
  });
});

describe('receiptFiscalFields re-export', () => {
  it.each([
    { mode: 'OFF', externalReference: 'U11-OFF', externalQr: 'U11-QR' },
    { mode: 'SANDBOX', externalReference: null, externalQr: 'U11-QR' },
    { mode: null, externalReference: 'U11-NO-MODE', externalQr: null },
    { mode: undefined, externalReference: '', externalQr: '' },
  ] as const)('does not include receipt data for mode $mode', (fields) => {
    const input = Object.freeze({ ...fields });
    const before = structuredClone(input);

    expect(receiptFiscalFields(input)).toBeUndefined();
    expect(input).toStrictEqual(before);
  });
});
