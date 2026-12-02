// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { SandboxIntegrator } from './fiscal';
import {
  enqueueFiscalDocument,
  processNextFiscalDocument,
  receiptFiscalFields,
} from './fiscal-store';

const now = new Date('2028-02-29T23:59:59.123Z');
const input = {
  organizationId: 'org_synthetic',
  branchId: 'branch_synthetic',
  kind: 'INVOICE' as const,
  localReference: 'SYN-1',
  payload: { units: 0, adjustmentMinor: -1, lines: [] },
  payloadHash: 'synthetic-hash',
  actorId: 'actor_synthetic',
  now,
};
const config = { integratorMode: 'SANDBOX', maxAttempts: 10, baseRetrySeconds: 60 };

function fixture() {
  const query = vi.fn<(sql: Prisma.Sql) => Promise<unknown[]>>().mockResolvedValue([config]);
  const execute = vi.fn<(sql: Prisma.Sql) => Promise<number>>().mockResolvedValue(1);
  const transaction = vi.fn(
    async (work: (tx: { $executeRaw: typeof execute }) => Promise<unknown>) =>
      work({ $executeRaw: execute })
  );
  const db = { $queryRaw: query, $transaction: transaction } as unknown as ScopedDb;
  return { db, query, execute, transaction };
}

function queued(overrides: { attempts?: number; maxAttempts?: number } = {}) {
  return {
    ...input,
    id: 'document_synthetic',
    kind: 'CREDIT_NOTE',
    originalLocalReference: 'SYN-original',
    status: 'QUEUED',
    attempts: 0,
    maxAttempts: 10,
    nextAttemptAt: now,
    externalReference: null,
    externalQr: null,
    lastError: null,
    ...overrides,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('enqueueFiscalDocument', () => {
  it.each([undefined, 'OFF'])('does not write when the mode is %s', async (integratorMode) => {
    const { db, query, transaction } = fixture();
    query.mockResolvedValue(integratorMode ? [{ ...config, integratorMode }] : []);

    await expect(enqueueFiscalDocument(db, input)).resolves.toEqual({ enabled: false });
    expect(query.mock.calls.map(([sql]) => sql.values)).toEqual([[input.organizationId]]);
    expect(transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['INVOICE', 'original', 'An invoice cannot link'],
    ['DEBIT_NOTE', undefined, 'DEBIT_NOTE must link'],
    ['CREDIT_NOTE', '', 'CREDIT_NOTE must link'],
    ['CREDIT_NOTE', '   ', 'CREDIT_NOTE must link'],
  ] as const)(
    'refuses %s with original reference %j before querying',
    async (kind, originalDocumentId, message) => {
      const { db, query, transaction } = fixture();

      await expect(
        enqueueFiscalDocument(db, { ...input, kind, originalDocumentId })
      ).rejects.toThrow(message);
      expect(query).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    }
  );

  it('uses the current instant when none is provided and keeps an empty payload', async () => {
    const { db, execute } = fixture();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      await enqueueFiscalDocument(db, { ...input, now: undefined, payload: {} });

      const values = execute.mock.calls[0]?.[0].values;
      expect(values?.[8]).toBe('{}');
      expect(values?.slice(11)).toEqual([
        now,
        new Date('2034-03-01T23:59:59.123Z'),
        input.actorId,
        now,
        now,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('binds the document and initial event to one transaction and preserves the payload', async () => {
    const { db, execute, transaction } = fixture();
    const result = await enqueueFiscalDocument(db, input);

    expect(result.enabled).toBe(true);
    if (!result.enabled) throw new Error('Expected configured store');
    const { documentId } = result;
    expect(transaction).toHaveBeenCalledOnce();
    expect(execute.mock.calls.map(([sql]) => sql.values)).toEqual([
      [
        documentId,
        input.organizationId,
        input.branchId,
        null,
        'INVOICE',
        null,
        input.localReference,
        'SANDBOX',
        JSON.stringify(input.payload),
        input.payloadHash,
        10,
        now,
        new Date('2034-03-01T23:59:59.123Z'),
        input.actorId,
        now,
        now,
      ],
      [expect.any(String), input.organizationId, input.branchId, documentId, now],
    ]);
  });
});

describe('processNextFiscalDocument', () => {
  it.each([undefined, 'OFF'])(
    'does not read the queue when the mode is %s',
    async (integratorMode) => {
      const { db, query, transaction } = fixture();
      query.mockResolvedValue(integratorMode ? [{ ...config, integratorMode }] : []);

      await expect(processNextFiscalDocument(db, input)).resolves.toBe('IDLE');
      expect(query).toHaveBeenCalledOnce();
      expect(transaction).not.toHaveBeenCalled();
    }
  );

  it('returns idle if no matching document is due', async () => {
    const { db, query, transaction } = fixture();
    query.mockResolvedValueOnce([config]).mockResolvedValueOnce([]);

    await expect(processNextFiscalDocument(db, input)).resolves.toBe('IDLE');
    expect(query.mock.calls.map(([sql]) => sql.values)).toEqual([
      [input.organizationId],
      [input.organizationId, input.branchId, 'SANDBOX', now],
    ]);
    expect(transaction).not.toHaveBeenCalled();
  });

  it.each([0, 1, 10])(
    'refuses a queued item with no retry budget left (%i attempts)',
    async (budget) => {
      const { db, query, transaction } = fixture();
      query
        .mockResolvedValueOnce([config])
        .mockResolvedValueOnce([queued({ attempts: budget, maxAttempts: budget })]);

      await expect(processNextFiscalDocument(db, input)).rejects.toThrow(
        'Fiscal retry budget is exhausted.'
      );
      expect(transaction).not.toHaveBeenCalled();
    }
  );

  it('does not submit or append an event if the claim lost a race', async () => {
    const { db, query, execute, transaction } = fixture();
    query.mockResolvedValueOnce([config]).mockResolvedValueOnce([queued()]);
    execute.mockResolvedValueOnce(0);
    const submit = vi.spyOn(SandboxIntegrator.prototype, 'submit');

    await expect(processNextFiscalDocument(db, input)).resolves.toBe('IDLE');
    expect(transaction).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
  });

  it('passes original local linkage and exact payload to the sandbox adapter', async () => {
    const { db, query, execute } = fixture();
    query.mockResolvedValueOnce([config]).mockResolvedValueOnce([queued()]);
    const submit = vi.spyOn(SandboxIntegrator.prototype, 'submit');

    await expect(processNextFiscalDocument(db, input)).resolves.toBe('PROCESSED');
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      kind: 'CREDIT_NOTE',
      localReference: input.localReference,
      originalLocalReference: 'SYN-original',
      payload: input.payload,
      payloadHash: input.payloadHash,
    });
    expect(execute.mock.calls[3]?.[0].values).toEqual([
      expect.any(String),
      input.organizationId,
      input.branchId,
      'document_synthetic',
      'SUBMITTING',
      'ACCEPTED',
      1,
      null,
      now,
    ]);
  });

  it.each([
    {
      attempts: 0,
      maxAttempts: 10,
      status: 'QUEUED',
      delay: 60_000,
      error: new Error('x'.repeat(501)),
      reason: 'x'.repeat(500),
    },
    {
      attempts: 8,
      maxAttempts: 10,
      status: 'QUEUED',
      delay: 3_600_000,
      error: 'offline',
      reason: 'Integrator unavailable.',
    },
    {
      attempts: 9,
      maxAttempts: 10,
      status: 'DEAD',
      delay: null,
      error: new Error('offline'),
      reason: 'offline',
    },
  ])(
    'records $status after a transient error on attempt index $attempts',
    async ({ attempts, maxAttempts, status, delay, error, reason }) => {
      const { db, query, execute } = fixture();
      query
        .mockResolvedValueOnce([config])
        .mockResolvedValueOnce([queued({ attempts, maxAttempts })]);
      vi.spyOn(SandboxIntegrator.prototype, 'submit').mockRejectedValueOnce(error);

      await expect(processNextFiscalDocument(db, input)).resolves.toBe('PROCESSED');
      expect(execute.mock.calls[2]?.[0].values.slice(0, 6)).toEqual([
        status,
        attempts + 1,
        delay === null ? null : new Date(now.getTime() + delay),
        null,
        null,
        reason,
      ]);
      expect(execute.mock.calls[3]?.[0].values.slice(4)).toEqual([
        'SUBMITTING',
        status,
        attempts + 1,
        reason,
        now,
      ]);
    }
  );

  it('records a permanent rejection without retrying', async () => {
    const { db, query, execute } = fixture();
    query.mockResolvedValueOnce([config]).mockResolvedValueOnce([queued()]);
    vi.spyOn(SandboxIntegrator.prototype, 'submit').mockResolvedValueOnce({
      outcome: 'REJECTED',
      reason: 'Synthetic decline',
    });

    await expect(processNextFiscalDocument(db, input)).resolves.toBe('PROCESSED');
    expect(execute.mock.calls[2]?.[0].values.slice(0, 6)).toEqual([
      'REJECTED',
      1,
      null,
      null,
      null,
      'Synthetic decline',
    ]);
    expect(execute.mock.calls[3]?.[0].values.slice(4)).toEqual([
      'SUBMITTING',
      'REJECTED',
      1,
      'Synthetic decline',
      now,
    ]);
  });
});

it.each([undefined, null, 'OFF', 'SANDBOX'] as const)(
  'does not expose receipt fiscal fields in mode %s',
  (mode) => {
    expect(
      receiptFiscalFields({ mode, externalReference: 'SANDBOX-SYN-1', externalQr: 'synthetic-qr' })
    ).toBeUndefined();
  }
);
