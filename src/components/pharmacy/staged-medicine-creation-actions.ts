'use server';

import { createTRPCContext } from '@/server/trpc';
import { pharmacyMedicineRouter } from '@/server/routers/pharmacy-medicine';
import { STAGED_CREATION_STOPPED } from '@/lib/pharmacy/migration/staged-creation';
import {
  readable,
  readCreationProgress,
  readNotCreatedRows,
} from './staged-medicine-creation-read';

async function caller() {
  return pharmacyMedicineRouter.createCaller(await createTRPCContext());
}

export async function readStagedMedicineCreation(batchId: string) {
  return readCreationProgress(batchId);
}

export async function requestStagedMedicineCreation(batchId: string, branchId?: string) {
  return readable(async () => {
    await (await caller()).createStagedMedicines(branchId ? { batchId, branchId } : { batchId });
    return (await caller()).stagedMedicineCreation({ batchId });
  });
}

export async function runStagedMedicineCreationStep(batchId: string) {
  return readable(
    async () => (await caller()).runStagedMedicineCreation({ batchId }),
    STAGED_CREATION_STOPPED
  );
}

export async function readNotCreatedStagedRows(selection: {
  branchId: string;
  sourceId: string;
  batchId: string;
}) {
  return readNotCreatedRows(selection);
}
