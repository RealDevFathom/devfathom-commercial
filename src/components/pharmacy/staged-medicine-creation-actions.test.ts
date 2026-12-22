import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const run = vi.fn();
  const create = vi.fn();
  const progress = vi.fn();
  const rows = vi.fn();
  return {
    run,
    create,
    progress,
    rows,
    context: vi.fn(async () => ({})),
    medicineCaller: vi.fn(() => ({
      runStagedMedicineCreation: run,
      createStagedMedicines: create,
      stagedMedicineCreation: progress,
    })),
    reviewCaller: vi.fn(() => ({ pharmacyMedicine: { stagedRows: rows } })),
  };
});
vi.mock('next/navigation', () => ({ unstable_rethrow: vi.fn() }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.context }));
vi.mock('@/server/routers/pharmacy-medicine', () => ({
  pharmacyMedicineRouter: { createCaller: mocks.medicineCaller },
}));
vi.mock('@/server/routers/pharmacy-staged-review', () => ({
  pharmacyStagedReviewRouter: { createCaller: mocks.reviewCaller },
}));

import {
  STAGED_CREATION_BUSY,
  STAGED_CREATION_STOPPED,
} from '@/lib/pharmacy/migration/staged-creation';
import {
  readNotCreatedStagedRows,
  requestStagedMedicineCreation,
  runStagedMedicineCreationStep,
} from './staged-medicine-creation-actions';

beforeEach(() => vi.clearAllMocks());

describe('DEV-1002 creation step answers in plain words', () => {
  it('passes the server plain stop and busy messages through', async () => {
    for (const message of [STAGED_CREATION_STOPPED, STAGED_CREATION_BUSY]) {
      mocks.run.mockRejectedValueOnce(new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message }));
      expect(await runStagedMedicineCreationStep('batch_1')).toEqual({ error: message });
    }
  });

  it('never shows "Nothing was changed. Try again." or a database message for a step', async () => {
    mocks.run.mockRejectedValueOnce(
      new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Invalid `prisma.medicineAlias.createMany()` invocation: Code: `23514`',
      })
    );
    expect(await runStagedMedicineCreationStep('batch_1')).toEqual({
      error: STAGED_CREATION_STOPPED,
    });
    mocks.run.mockRejectedValueOnce(new Error('connection reset'));
    expect(await runStagedMedicineCreationStep('batch_1')).toEqual({
      error: STAGED_CREATION_STOPPED,
    });
  });

  it('still names the refusals a person can act on', async () => {
    mocks.run.mockRejectedValueOnce(
      new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Creating these medicines needs an approved request first.',
      })
    );
    expect(await runStagedMedicineCreationStep('batch_1')).toEqual({
      error: 'Creating these medicines needs an approved request first.',
    });
    mocks.run.mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
    expect(await runStagedMedicineCreationStep('batch_1')).toEqual({
      error: 'You need catalog edit or review permission for this.',
    });
  });

  it('passes the "many rows refused for one reason" stop through in plain words', async () => {
    const message =
      'Creating stopped: many rows were refused for the same reason: a value is not accepted by the catalog. Nothing was recorded for these rows, and medicines already created are kept. Tell your administrator.';
    mocks.run.mockRejectedValueOnce(new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message }));
    expect(await runStagedMedicineCreationStep('batch_1')).toEqual({ error: message });
  });

  it('lists rows not created through the staged review read, first ten only', async () => {
    const selection = { branchId: 'branch_1', sourceId: 'source_1', batchId: 'batch_1' };
    mocks.rows.mockResolvedValueOnce({
      total: 12,
      rows: Array.from({ length: 12 }, (_, index) => ({
        id: `row_${index}`,
        rowNumber: 18_001 + index,
        productName: `Fixture ${index}`,
        notCreatedReason: 'A value in this row is not accepted by the catalog.',
      })),
    });
    const listed = await readNotCreatedStagedRows(selection);
    expect(mocks.rows).toHaveBeenCalledWith({ ...selection, filter: 'not-created', page: 1 });
    expect('data' in listed && listed.data?.total).toBe(12);
    expect('data' in listed && listed.data?.rows.length).toBe(10);
    expect('data' in listed && listed.data?.rows[0]).toEqual({
      rowId: 'row_0',
      rowNumber: 18_001,
      productName: 'Fixture 0',
      reason: 'A value in this row is not accepted by the catalog.',
    });
  });
});

describe('staged medicine server action context', () => {
  it('checks the current session even when a client supplies a previous context and rows', async () => {
    const selection = { branchId: 'branch_1', sourceId: 'source_1', batchId: 'batch_1' };
    const reviewer = { session: { user: { id: 'reviewer' } } };
    const other = { session: { user: { id: 'other' } } };
    mocks.context.mockResolvedValueOnce(reviewer).mockResolvedValueOnce(other);
    mocks.rows
      .mockResolvedValueOnce({
        total: 1,
        rows: [{ id: 'row_1', rowNumber: 1, productName: 'Fixture', notCreatedReason: 'Refused' }],
      })
      .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN', message: 'Private details' }));

    const first = await readNotCreatedStagedRows(selection);
    expect(first.data?.rows).toHaveLength(1);
    // @ts-expect-error A direct client request can append arguments outside the typed signature.
    const denied = await readNotCreatedStagedRows(selection, reviewer, first.data);
    expect(denied).toEqual({
      error: 'You need catalog edit or review permission for this.',
    });
    expect(mocks.context.mock.calls).toEqual([[], []]);
    expect(mocks.reviewCaller.mock.calls).toEqual([[reviewer], [other]]);
    expect(mocks.rows).toHaveBeenCalledTimes(2);
  });

  it('refreshes progress with a fresh caller only after the creation request succeeds', async () => {
    const write = Promise.withResolvers<void>();
    const mutationContext = { audit: { detail: { operation: 'create' } } };
    const readContext = { audit: { detail: {} } };
    mocks.context.mockResolvedValueOnce(mutationContext).mockResolvedValueOnce(readContext);
    mocks.create.mockReturnValueOnce(write.promise);
    const progress = { request: { id: 'edit_1', status: 'PENDING' }, remaining: 12 };
    mocks.progress.mockResolvedValueOnce(progress);

    const clientContext = { session: { user: { id: 'other' } } };
    const stale = { request: null, remaining: 12 };
    // @ts-expect-error Client-supplied context and progress must not override server reads.
    const result = requestStagedMedicineCreation('batch_1', 'branch_1', clientContext, stale);
    await vi.waitFor(() =>
      expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
        batchId: 'batch_1',
        branchId: 'branch_1',
      })
    );
    expect(mocks.progress).not.toHaveBeenCalled();
    write.resolve();

    expect(await result).toEqual({ data: progress });
    expect(mocks.context.mock.calls).toEqual([[], []]);
    expect(mocks.medicineCaller.mock.calls).toEqual([[mutationContext], [readContext]]);
    expect(mocks.progress).toHaveBeenCalledExactlyOnceWith({ batchId: 'batch_1' });
  });
});
