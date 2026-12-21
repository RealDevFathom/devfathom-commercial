import 'server-only';
import { createHash } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertBranchTransferAllowed, BranchTransferPolicyError } from './branch-transfer-policy';
import {
  CentralPurchasingError,
  createSuggestedTransferDraft,
  requireOrganizationPurchaser,
} from './central-purchasing';
import {
  suggestInterbranchTransfers,
  type TransferSuggestionPolicy,
} from './interbranch-transfer-suggestions';
import { blockReasonFor } from './inventory';
import { loadStockCandidatesForRead } from './stock-ledger';
import { lockStockRowsFrom } from './stock-lock-order';

type Scope = { organizationId: string; actorId: string };
type Request = {
  medicineId: string;
  fromBranchId: string;
  toBranchId: string;
  destinationStockLocationId: string;
  windowDays: number;
  policy: TransferSuggestionPolicy;
};

/** The same rolling completed-sales rate as reorder drafts. A missing history
 * is not evidence that an entire branch's stock is surplus. */
async function readPosition(
  db: ScopedDb,
  organizationId: string,
  branchId: string,
  input: Request,
  coldChain: boolean,
  at: Date
) {
  const { medicineId, windowDays, destinationStockLocationId } = input;
  const scope = { organizationId, branchId };
  const since = new Date(at.getTime() - windowDays * 86_400_000);
  const sales = await db.pharmacySaleLine.aggregate({
    where: {
      ...scope,
      medicineId,
      sale: { status: 'COMPLETED', completedAt: { gte: since, lt: at } },
    },
    _sum: { canonicalUnits: true },
  });
  const sold = sales._sum.canonicalUnits;
  if (!sold || sold < 0 || !Number.isSafeInteger(sold)) return null;

  const candidates = (await loadStockCandidatesForRead(db, scope, medicineId)).filter(
    (candidate) => blockReasonFor(candidate, { ...scope, at }) === null
  );
  const locations = await db.pharmacyStockLocation.findMany({
    where: {
      ...scope,
      active: true,
      kind: { in: ['STORE', 'RACK_BIN', 'FRIDGE', 'SAFE'] },
      ...(coldChain ? { coldChain: true } : {}),
      id: { in: [...candidates.map((c) => c.stockLocationId), destinationStockLocationId] },
    },
    select: { id: true },
  });
  const usable = new Set(locations.map((l) => l.id));
  if (branchId === input.toBranchId && !usable.has(destinationStockLocationId)) return null;

  const lots = await db.pharmacyInventoryLot.findMany({
    where: { ...scope, id: { in: candidates.map((c) => c.inventoryLotId) }, batch: { medicineId } },
    select: { id: true, manufacturingBatchId: true },
  });
  const recalls = await db.pharmacyRecallNotice.findMany({
    where: {
      organizationId,
      status: 'OPEN',
      OR: [{ medicineId }, { batchId: { in: lots.map((l) => l.manufacturingBatchId) } }],
    },
    select: { medicineId: true, batchId: true },
  });
  if (recalls.some((r) => r.medicineId === medicineId)) return null;
  const recalled = new Set(recalls.map((r) => r.batchId));
  const eligible = new Set(
    lots.filter((l) => !recalled.has(l.manufacturingBatchId)).map((l) => l.id)
  );
  const available = candidates.filter(
    (c) => usable.has(c.stockLocationId) && eligible.has(c.inventoryLotId)
  );
  // Don't understate destination cover or infer shelf life for undated stock.
  if (available.some((c) => !c.expiresAt)) return null;
  return {
    branchId,
    medicineId,
    destinationStockLocationId,
    forecastDailyUnits: sold / windowDays,
    lots: available.map((c) => ({
      lotId: c.inventoryLotId,
      stockLocationId: c.stockLocationId,
      availableUnits: c.availableUnits,
      expiresAt: c.expiresAt!,
    })),
  };
}

/** Both branch assignments must have been checked by the procurement router. */
export async function suggestCentralTransfer(
  db: ScopedDb,
  scope: Scope,
  input: Request,
  at = new Date()
) {
  await requireOrganizationPurchaser(db, scope);
  const { organizationId } = scope;
  const { medicineId, fromBranchId, toBranchId } = input;
  const medicine = await db.medicine.findFirst({
    where: { organizationId, id: medicineId, saleable: true, controlled: false },
    select: { coldChain: true },
  });
  if (!medicine || fromBranchId === toBranchId) return null;
  // Drafts don't reserve units. Avoid promising the same surplus or filling the
  // same shortage again while an earlier request is outstanding.
  const outstanding = await db.pharmacyInterbranchTransfer.findFirst({
    where: {
      organizationId,
      OR: [{ fromBranchId }, { toBranchId }],
      status: { in: ['DRAFT', 'ALLOCATED', 'APPROVED', 'DISPATCHED', 'PARTIALLY_RECEIVED'] },
      lines: { some: { sourceLot: { batch: { medicineId } } } },
    },
    select: { id: true },
  });
  if (outstanding) return null;
  const source = await readPosition(
    db,
    organizationId,
    fromBranchId,
    input,
    medicine.coldChain,
    at
  );
  const destination = await readPosition(
    db,
    organizationId,
    toBranchId,
    input,
    medicine.coldChain,
    at
  );
  if (!source || !destination) return null;
  const [suggestion] = suggestInterbranchTransfers([source, destination], input.policy, at);
  if (!suggestion || suggestion.fromBranchId !== fromBranchId) return null;
  try {
    await assertBranchTransferAllowed(db, {
      organizationId,
      fromBranchId,
      toBranchId,
      at,
      requireSwitch: true,
      sourceLotIds: suggestion.lines.map((l) => l.sourceLotId),
    });
  } catch (error) {
    if (error instanceof BranchTransferPolicyError) throw new CentralPurchasingError('FORBIDDEN');
    throw error;
  }
  return {
    suggestion,
    fingerprint: createHash('sha256').update(JSON.stringify(suggestion)).digest('hex'),
  };
}

/** Inside the caller's transaction, serialize competing confirmations for this
 * medicine and recalculate from current evidence. Never accept lines from the client. */
export async function draftCentralTransfer(
  db: ScopedDb,
  scope: Scope,
  input: Request & { fingerprint: string }
) {
  await requireOrganizationPurchaser(db, scope);
  await lockStockRowsFrom(
    db,
    scope.organizationId,
    Prisma.sql`SELECT ${input.medicineId}::text AS "medicineId"`,
    { medicine: 'update' }
  );
  const plan = await suggestCentralTransfer(db, scope, input);
  if (!plan || plan.fingerprint !== input.fingerprint)
    throw new CentralPurchasingError('INVALID_ALLOCATION');
  return createSuggestedTransferDraft(db, scope, plan.suggestion);
}
