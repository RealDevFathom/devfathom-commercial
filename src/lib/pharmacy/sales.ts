import { paymentDetailLabel } from './manual-payments';
import { reversedTenderRefundIds } from './card-terminal/provider-refunds';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { PREPAID_PROVIDER } from './prepaid-tiers';
import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { legacyStripOption, packLevelCanonicalUnits } from './counter-pricing';
import { mrpRoundingIncrementForLot, priceFromLot } from './medicine';
import { COUNTER_DISCOUNT_NOTICES } from './counter-messages';
import {
  BillDiscountRefused,
  billShareHeldByTier,
  planBillDiscount,
  type BillDiscountRequest,
} from './bill-discount';
import {
  lineDiscountRoomMinor,
  maxDiscountMinorFor,
  minimumPriceForMargin,
} from './smart-discount';
import { readDiscountLimits } from './smart-discount-service';
import {
  branchUnknownLossProbability,
  estimateLossMinor,
  lossProbability,
  notifyCapture,
  resolveVisit,
  serverUnitPriceMinor,
  MAX_COUNTER_DEMAND_QUANTITY,
  UNCONFIRMED_COUNTER_MISS,
} from './lost-sales';
import type { LostSaleOutcome } from './lost-sales';
import {
  apportionDiscount,
  saleAllocationMoney,
  returnedMoney,
  priceReturn,
} from './sale-line-money';
import { hashDeviceSecret } from '@/lib/retail-terminal/device-secret';
import { canonicalJson } from './offline-snapshot-envelope';
import { checkEnvelope } from './offline-snapshot-envelope';
import type { OfflineSnapshotEnvelope } from './offline-snapshot-envelope';
import { checkSafetyLease } from './offline-safety-lease';
import { SNAPSHOT_SIGNING_KEY_ID, verifySnapshotSignature } from './offline-snapshots';
import {
  authorizeControlledRestoration,
  ControlledRestorationDenied,
  type ControlledRestorationPin,
  type ControlledRestorationWitness,
} from './controlled-restoration-authorization';
import { pharmacistCheckOffMarker } from './pharmacist-check-policy';
import { appendControlledRestorations, lockRegister } from './controlled-register';
import { lockStockBalances, lockStockRowsFrom } from './stock-lock-order';
import { assertStoredPharmacyMayOperate } from './regulatory';
import { isRefillCycleCampaignKey } from './refill-subscription-rules';
import { assertVoucherEligibleLine, VoucherScopeError } from './voucher-scope';
import { assertVoucherIssuerRights, VoucherIssuerRevoked } from './voucher-controls';
import {
  allocateForSale,
  allocateReservedForSale,
  lockMedicineBalances,
  reverseMovements,
  saleLineLotFitsFor,
} from './stock-ledger';
import {
  claimSoldPackSerial,
  PharmacySerializedPackError,
  releaseSoldPackSerials,
  resolveSerializedPackForSale,
  SERIALIZED_PACK_APPROVAL_POLICY,
  serializedPackOverrideReason,
  type ResolvedSerializedPack,
} from './serialized-pack-sale';
import type { LedgerScope, ReservedSaleAllocation } from './stock-ledger';
import { recordQuarantineHold } from './quarantine-holds';
import { postSaleReturnEntry, postUnidentifiedSaleReturnEntry } from './finance-postings';
import { reverseSaleFills } from './rx-prescription-reference';
import { releaseVoidedSaleRedemptions } from './loyalty-void-release';
import { anyCardTerminalTender } from './card-terminal/open-attempts';
import {
  backInStockQueue,
  backInStockReference,
  DAY_MS,
  readBackInStockPolicy,
  restockRequestCutoff,
  selectRecoveryLine,
  type BackInStockPolicy,
} from './back-in-stock';
import { priceCounterPromotion, promotionApprovalPolicy } from './promotions';
import { hasKnownExpiryPassed } from './unrecorded-batch';

/**
 * DEV-911: the witness for restoring a controlled sale line (a void or a return at the counter).
 * With the owner's pharmacist check on, exactly `authorizeControlledRestoration`. With it off,
 * a refusal there gives way: the restoration is recorded by the acting user and its register
 * correction carries the owner-switched-off marker, which the database accepts only while the
 * setting is off at that version. The setting is read only when the witness was refused.
 */
export async function controlledSaleRestorationWitness(
  db: ScopedDb,
  scope: LedgerScope,
  input?: ControlledRestorationPin
): Promise<ControlledRestorationWitness> {
  try {
    return await authorizeControlledRestoration(db, scope, input);
  } catch (error) {
    if (!(error instanceof ControlledRestorationDenied)) throw error;
    const marker = await pharmacistCheckOffMarker(db, scope.organizationId);
    if (!marker) throw error;
    return { witnessedByUserId: scope.actorId, signatureRef: marker };
  }
}

/**
 * Re-exported from `./medicine`, where MED-08 pricing now lives so the counter
 * can preview a price in the browser without pulling Prisma into the bundle.
 * Existing server callers keep importing it from here.
 */
export { priceFromLot };

export const OFFLINE_REPLAY_MAX_AGE_DAYS = 7;

export type PharmacyLeasedReceipt = {
  leaseId: string;
  receiptNumber: number;
  originalSaleAt: string;
  envelope: OfflineSnapshotEnvelope;
  signature: string;
};

export type PharmacyCommandAuthentication = { deviceSecret: string; signature: string };

/** HMAC-SHA256 over UTF-8 domain + canonical JSON; the 256-bit enrollment
 * secret stays on the device and in the authenticated request, never the log.
 * This authenticates device origin, not independent proof of wall-clock time. */
export function signPharmacyCommand(
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  deviceId: string,
  payload: unknown,
  deviceSecret: string
) {
  return createHmac('sha256', deviceSecret)
    .update('pharmacy-offline-command:v1\n')
    .update(
      canonicalJson({
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        deviceId,
        payload,
      })
    )
    .digest('hex');
}

export async function authenticatePharmacyCommand(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  deviceId: string,
  payload: unknown,
  authentication?: PharmacyCommandAuthentication
) {
  if (
    !authentication ||
    !/^pcd_[A-Za-z0-9_-]{43}$/.test(authentication.deviceSecret) ||
    !/^[0-9a-f]{64}$/.test(authentication.signature)
  )
    throw new PharmacySaleError('INVALID_COMMAND_SIGNATURE');
  const rows = await db.$queryRaw<Array<{ deviceSecretHash: string }>>(Prisma.sql`
    SELECT "deviceSecretHash" FROM pharmacy_registered_devices
    WHERE id = ${deviceId} AND "organizationId" = ${scope.organizationId}
      AND "branchId" = ${scope.branchId} AND status = 'ACTIVE' AND "revokedAt" IS NULL
    FOR SHARE`);
  const device = rows[0];
  if (
    !device ||
    device.deviceSecretHash !== hashDeviceSecret(authentication.deviceSecret) ||
    !timingSafeEqual(
      Buffer.from(authentication.signature, 'hex'),
      Buffer.from(signPharmacyCommand(scope, deviceId, payload, authentication.deviceSecret), 'hex')
    )
  )
    throw new PharmacySaleError('INVALID_COMMAND_SIGNATURE');
}

/** The signed server window bounds the original client sale instant. The
 * settlement authenticates this entire payload with the device command MAC
 * before using the timestamp; the snapshot signature authenticates the window. */
export function validateLeasedReceiptReplay(
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  deviceId: string,
  input: PharmacyLeasedReceipt,
  nowMs = Date.now()
) {
  const saleMs = Date.parse(input.originalSaleAt);
  if (!Number.isFinite(saleMs) || saleMs > nowMs)
    throw new PharmacySaleError('INVALID_REPLAY_TIME');
  if (nowMs - saleMs > OFFLINE_REPLAY_MAX_AGE_DAYS * 86_400_000)
    throw new PharmacySaleError('replay_stale');
  if (!input.leaseId || !Number.isSafeInteger(input.receiptNumber) || input.receiptNumber < 1)
    throw new PharmacySaleError('INVALID_RECEIPT_LEASE');
  if (
    input.envelope.signingKeyId !== SNAPSHOT_SIGNING_KEY_ID ||
    !verifySnapshotSignature(input.envelope, input.signature) ||
    !checkEnvelope({
      envelope: input.envelope,
      scope: { ...scope, deviceId },
      nowMs: saleMs,
      heldVersion: null,
      payloadHash: input.envelope.payloadHash,
    }).ok ||
    !checkSafetyLease(
      {
        lease: input.envelope.safetyLease,
        appliedRecallVersion: input.envelope.safetyLease.recallVersion,
        recalledBatchIds: [],
      },
      saleMs
    ).ok
  )
    throw new PharmacySaleError('INVALID_SAFETY_LEASE');
}

export class PharmacySaleError extends Error {
  constructor(
    readonly reason:
      | 'INVALID_COMMAND_SIGNATURE'
      | 'replay_stale'
      | 'INVALID_REPLAY_TIME'
      | 'INVALID_RECEIPT_LEASE'
      | 'INVALID_SAFETY_LEASE'
      | 'NOT_FOUND'
      | 'INVALID_STATE'
      | 'INVALID_QUANTITY'
      | 'INVALID_SALE_UNIT'
      | 'INVALID_PRICE'
      | 'PRICE_ABOVE_MRP'
      | 'LINE_PRICE_CHANGED'
      | 'MARGIN_GUARDRAIL'
      | 'DISCOUNT_ABOVE_MAXIMUM'
      | 'APPROVAL_REQUIRED'
      | 'REGULATED_DISCOUNT_REFUSED'
      | 'VOUCHER_CATEGORY_REFUSED'
      | 'VOUCHER_INVALID'
      | 'VOUCHER_PIN_REQUIRED'
      | 'RETURN_EXCEEDS_SOLD'
      | 'IDEMPOTENCY_CONFLICT'
      | 'CONSENT_REQUIRED'
      | 'UNSAFE_STOCK'
      | 'CROSS_BRANCH_REFERENCE'
      | 'BILL_HAS_PAYMENTS'
      | 'BILL_HAS_CARD_TERMINAL_PAYMENT'
      | 'NOT_BILL_OWNER'
      // DEV-956: the owner has not switched the whole-bill discount on.
      | 'BILL_DISCOUNT_OFF'
      // DEV-956: a whole-bill discount is given only before any payment on the bill.
      | 'BILL_DISCOUNT_AFTER_PAYMENT'
      // DEV-956: a paid bill with a whole-bill discount takes no new line.
      | 'BILL_DISCOUNT_LOCKED_BY_PAYMENT'
      // DEV-966: the prepaid tier priced on top of the bill share, so the bill is fixed.
      | 'BILL_DISCOUNT_LOCKED_BY_PREPAID_TIER'
      // DEV-977B: a line is changed or taken off only before any payment on the bill.
      | 'LINE_LOCKED_BY_PAYMENT'
      // DEV-977B: a line with dispensing records (controlled register, prescription, pharmacist
      // review, emergency supply, substitution, a scanned serialized pack) stays as recorded.
      | 'LINE_HAS_DISPENSING_RECORD'
      // DEV-977B: a line whose price was approved for its quantity (manual discount, voucher,
      // batch override) is changed by taking it off and adding it again with its approval.
      | 'PACK_CHECK_REQUIRED'
      | 'LINE_CHANGE_NEEDS_READD'
      // DEV-977B: a customer order's or refill's bill holds the lines that order reserved and
      // packed; it is settled through its own flow, never changed line by line at the counter.
      | 'LINE_ON_ORDER_BILL'
      // DEV-977B: a sale an offline counter sealed and the server replayed is a closed record.
      | 'LINE_ON_OFFLINE_SALE'
      // DEV-977B: a bill started in a cash shift that has since closed; a closed shift never
      // changes, so neither do the lines it rang up.
      | 'LINE_ON_CLOSED_SHIFT'
  ) {
    super(reason);
  }
}

/** DEV-66: why an automatic discount was not applied; the counter shows its sentence. */
export type PharmacyDiscountNotice = keyof typeof COUNTER_DISCOUNT_NOTICES;

export function validateDiscount(input: {
  regulated: boolean;
  discountMinor: number;
  grossMinor: number;
  costMinor: number;
  approvedByUserId?: string;
  approvalPolicy?: string;
  /** DEV-66: the branch's configured minimum margin on a discounted line, in bps. */
  minMarginBps?: number;
  /**
   * DEV-66: the owner's maximum discount, in bps of the gross. Every discount (manual,
   * promotion or voucher) is refused above it, whoever approved it. Required: a caller
   * that cannot read the owner's maximum cannot give a discount.
   */
  maxDiscountBps: number;
}) {
  if (input.discountMinor < 0 || input.discountMinor > input.grossMinor)
    throw new PharmacySaleError('MARGIN_GUARDRAIL');
  if (input.regulated && input.discountMinor > 0)
    throw new PharmacySaleError('REGULATED_DISCOUNT_REFUSED');
  if (input.discountMinor > 0 && (!input.approvedByUserId || !input.approvalPolicy))
    throw new PharmacySaleError('APPROVAL_REQUIRED');
  if (input.discountMinor > maxDiscountMinorFor(input.grossMinor, input.maxDiscountBps))
    throw new PharmacySaleError('DISCOUNT_ABOVE_MAXIMUM');
  // Even an undiscounted line is never sold below its cost.
  if (input.grossMinor - input.discountMinor < input.costMinor)
    throw new PharmacySaleError('MARGIN_GUARDRAIL');
  // DEV-966: the one line-room rule the whole-bill discount also uses: the owner's maximum on
  // the line's price and the minimum-margin price on its cost.
  if (
    input.discountMinor > 0 &&
    input.discountMinor >
      lineDiscountRoomMinor({
        grossMinor: input.grossMinor,
        costMinor: input.costMinor,
        minMarginBps: input.minMarginBps ?? 0,
        maxDiscountBps: input.maxDiscountBps,
      })
  )
    throw new PharmacySaleError('MARGIN_GUARDRAIL');
}

export function priceMixedLotAllocation(
  allocations: readonly { units: number; unitPriceMinor: number }[],
  quantity: number,
  canonicalUnitsPerSaleUnit: number
) {
  let weightedMinorUnits = 0;
  const allocationGrossMinors = allocations.map((allocation) => {
    const before = Math.floor(weightedMinorUnits / canonicalUnitsPerSaleUnit);
    weightedMinorUnits += allocation.units * allocation.unitPriceMinor;
    return Math.floor(weightedMinorUnits / canonicalUnitsPerSaleUnit) - before;
  });
  const grossMinor = Math.floor(weightedMinorUnits / canonicalUnitsPerSaleUnit);
  if (
    !Number.isSafeInteger(weightedMinorUnits) ||
    !Number.isSafeInteger(grossMinor) ||
    grossMinor < 0 ||
    quantity <= 0
  )
    throw new PharmacySaleError('INVALID_QUANTITY');
  return { grossMinor, unitPriceMinor: Math.floor(grossMinor / quantity), allocationGrossMinors };
}

async function saleInScope(db: ScopedDb, scope: LedgerScope, saleId: string) {
  const sale = await db.pharmacySale.findFirst({
    where: { id: saleId, organizationId: scope.organizationId, branchId: scope.branchId },
    include: {
      lines: { include: { medicine: true } },
      customerOrder: { select: { shopOrder: { select: { id: true } } } },
    },
  });
  if (!sale) throw new PharmacySaleError('CROSS_BRANCH_REFERENCE');
  return sale;
}

async function event(
  db: ScopedDb,
  scope: LedgerScope,
  saleId: string,
  kind: Parameters<typeof db.pharmacySaleEvent.create>[0]['data']['kind'],
  reason?: string,
  payload?: Prisma.InputJsonValue
) {
  return db.pharmacySaleEvent.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      saleId,
      kind,
      actorId: scope.actorId,
      reason,
      payload,
    },
  });
}

/** X11b: a client request key plus the request's payload, so a retry returns the first bill. */
export type CreateSaleRequestKey = { key: string; payload: Prisma.InputJsonValue };

export function requestFingerprint(payload: Prisma.InputJsonValue) {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

export async function createSale(
  db: ScopedDb,
  scope: LedgerScope,
  quotation = false,
  /** A caller-specific precondition, checked after the shared gate and before the insert. */
  beforeCreate?: () => Promise<void>,
  requestKey?: CreateSaleRequestKey
) {
  // Every creation path (counter, offline replay, customer orders) shares this gate.
  await assertStoredPharmacyMayOperate(db, scope.organizationId, scope.branchId, {
    name: 'pharmacy.sale.create',
  });
  const hash = requestKey ? requestFingerprint(requestKey.payload) : null;
  if (requestKey) {
    // Serialize identical requests by organisation, branch, actor and key.
    await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(
      hashtextextended(${[scope.organizationId, scope.branchId, scope.actorId, 'open-bill', requestKey.key].join(':')}, 0))`;
    const previous = await db.pharmacySale.findFirst({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        createdByUserId: scope.actorId,
        clientRequestKey: requestKey.key,
      },
    });
    if (previous) {
      if (previous.clientRequestHash !== hash) throw new PharmacySaleError('IDEMPOTENCY_CONFLICT');
      return previous;
    }
  }
  await beforeCreate?.();
  const sale = await db.pharmacySale.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      createdByUserId: scope.actorId,
      status: quotation ? 'QUOTATION' : 'OPEN',
      ...(requestKey ? { clientRequestKey: requestKey.key, clientRequestHash: hash } : {}),
    },
  });
  await event(db, scope, sale.id, quotation ? 'QUOTATION_CREATED' : 'CREATED');
  return sale;
}

type AddSaleLineInput = {
  saleId: string;
  medicineId: string;
  presentationId: string;
  packLevelId: string;
  saleUnit: 'PACK' | 'STRIP' | 'UNIT';
  quantity: number;
  canonicalUnitsPerSaleUnit: number;
  discountKind?: 'DISCOUNT' | 'PROMOTION' | 'COMPLIMENTARY';
  discountMinor?: number;
  /** Refuse a percentage discount if allocation changes the gross it was calculated on. */
  expectedGrossMinor?: number;
  /** DEV-27: a stored voucher to redeem; it sets the discount and its approval. */
  voucherId?: string;
  /**
   * DEV-819: set only by the counter after the redeeming cashier re-entered their own PIN.
   * A voucher line without it is refused.
   */
  voucherCashierPinVerified?: true;
  approvedByUserId?: string;
  approvalPolicy?: string;
  override?: { inventoryLotId: string; reason: string; approvalPolicy: string };
  /**
   * DEV-92: the GS1 DataMatrix scanned off the one serialized pack this line sells.
   * DEV-843: `fefoApprovalPolicy` is set only by the server from a verified manager or owner
   * PIN; without it a pack whose lot is not the earliest-expiry one is refused.
   */
  scannedPack?: { payload: string; fefoApprovalPolicy?: string };
  /** Exact lot selected by a shelf sticker; allocation still enforces FEFO approval. */
  shelfLabelLotId?: string;
  idempotencyKey: string;
};

/** Take the organization-wide request lock before any prescription, register or stock lock.
 * Multi-line offline commands hold all their line keys before preparing stock. */
export async function lockSaleLineKey(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId'>,
  idempotencyKey: string
) {
  await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(
    hashtextextended(${scope.organizationId + ':sale-line:' + idempotencyKey}, 0))`;
}

/** Read committed line evidence without dispensing or consuming a voucher again. */
export async function replaySaleLine(db: ScopedDb, scope: LedgerScope, input: AddSaleLineInput) {
  await lockSaleLineKey(db, scope, input.idempotencyKey);
  const previous = await db.pharmacySaleLine.findFirst({
    where: {
      organizationId: scope.organizationId,
      idempotencyKey: input.idempotencyKey,
    },
    include: { allocations: { orderBy: { stockMovementId: 'asc' } } },
  });
  if (!previous) return null;
  // Saved lines are never re-priced, so an omitted manual discount means none. Only a
  // voucher or automatic promotion priced the line itself, and either needs no manual discount.
  const manualDiscountRequested = Boolean(input.discountKind || input.discountMinor);
  // DEV-956: a whole-bill share goes only onto a line added with no discount of its own, so
  // the line was added with none; the share given later is not part of this request.
  const discountChanged = previous.voucherId
    ? false
    : previous.promotionId || previous.billDiscountMinor > 0
      ? manualDiscountRequested
      : previous.discountKind !== (input.discountKind ?? null) ||
        previous.discountMinor !== (input.discountMinor ?? 0);
  // Never return another branch's line or let a key silently change its target or quantity.
  if (
    previous.branchId !== scope.branchId ||
    previous.saleId !== input.saleId ||
    previous.medicineId !== input.medicineId ||
    previous.presentationId !== input.presentationId ||
    previous.packLevelId !== input.packLevelId ||
    previous.saleUnit !== input.saleUnit ||
    previous.quantity !== input.quantity ||
    previous.canonicalUnitsPerSaleUnit !== input.canonicalUnitsPerSaleUnit ||
    (input.expectedGrossMinor !== undefined && previous.grossMinor !== input.expectedGrossMinor) ||
    previous.voucherId !== (input.voucherId ?? null) ||
    discountChanged
  )
    throw new PharmacySaleError('IDEMPOTENCY_CONFLICT');
  const { allocations, ...line } = previous;
  return {
    line,
    allocation: {
      allocations: allocations.map((part) => ({
        inventoryLotId: part.inventoryLotId,
        stockLocationId: part.stockLocationId,
        units: part.canonicalUnits,
      })),
      movementIds: allocations.map((part) => part.stockMovementId),
      recommendedLotId: null,
      blocked: [],
      overrideId: null,
      discrepancyId: null,
    },
    replayed: true,
  };
}

/**
 * DEV-830 (F05): the canonical units in one sale unit come from the stored medicine,
 * presentation and pack hierarchy, never from the request. The pack level must belong
 * to the line's presentation and that presentation to its medicine. A loose UNIT is one
 * canonical unit. A PACK or STRIP holds exactly what its stored level holds, or what a
 * lot of this medicine at this branch was received as at that level (the counter's
 * DEV-717 fallback). Anything else is refused before quota, stock or price is touched.
 */
export async function assertSaleUnitConversion(
  db: ScopedDb,
  scope: LedgerScope,
  input: Pick<
    AddSaleLineInput,
    'medicineId' | 'presentationId' | 'packLevelId' | 'saleUnit' | 'canonicalUnitsPerSaleUnit'
  >,
  at = new Date()
): Promise<void> {
  const packLevels = await db.packLevel.findMany({
    where: {
      organizationId: scope.organizationId,
      presentationId: input.presentationId,
      presentation: { organizationId: scope.organizationId, medicineId: input.medicineId },
    },
    select: {
      id: true,
      level: true,
      parentPackLevelId: true,
      unitsPerParent: true,
      effectiveFrom: true,
      effectiveTo: true,
      versionGroupId: true,
      presentation: { select: { presentation: true, dosageForm: true } },
    },
  });
  if (!packLevels.some((level) => level.id === input.packLevelId))
    throw new PharmacySaleError('INVALID_SALE_UNIT');
  if (input.saleUnit === 'UNIT') {
    if (input.canonicalUnitsPerSaleUnit !== 1) throw new PharmacySaleError('INVALID_SALE_UNIT');
    return;
  }
  if (
    packLevelCanonicalUnits({ packLevels, packLevelId: input.packLevelId, at }).includes(
      input.canonicalUnitsPerSaleUnit
    )
  )
    return;
  // Legacy strips are accepted only at the multiplier derived from this tenant's
  // stored, reviewed box wording. PACK and UNIT retain their existing checks.
  const pack = packLevels.find((level) => level.id === input.packLevelId)!;
  if (
    input.saleUnit === 'STRIP' &&
    legacyStripOption({
      packLevels,
      packLevelId: input.packLevelId,
      presentation: pack.presentation?.presentation,
      dosageForm: pack.presentation?.dosageForm ?? null,
    })?.canonicalUnitsPerSaleUnit === input.canonicalUnitsPerSaleUnit
  )
    return;
  const received = await db.pharmacyInventoryLot.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      packLevelId: input.packLevelId,
      unitsPerPack: input.canonicalUnitsPerSaleUnit,
      batch: { medicineId: input.medicineId },
    },
    select: { id: true },
  });
  if (!received) throw new PharmacySaleError('INVALID_SALE_UNIT');
}

/**
 * `applyCounterPromotions` (#727) is set only by the online counter. Offline replay and
 * reserved customer orders keep the price they quoted, so they never opt in.
 */
type ReviewedOfflinePrice = {
  id: string;
  printedMrpMinor: number;
  unitsPerPack: number;
  roundingIncrementMinor: number;
  lineTotalMinor: number;
};

export async function addSaleLine(
  db: ScopedDb,
  scope: LedgerScope,
  input: AddSaleLineInput,
  options: {
    reviewedPrice?: ReviewedOfflinePrice;
    applyCounterPromotions?: boolean;
    /** DEV-830: offline replay checks the sale unit against the setup at the signed sale time. */
    saleUnitAt?: Date;
  } = {}
) {
  return addSaleLineWithAllocation(
    db,
    scope,
    input,
    undefined,
    options.applyCounterPromotions,
    options.saleUnitAt,
    undefined,
    options.reviewedPrice
  );
}

/** Internal customer-order path; never accepted by the counter's public input schema.
 * Caller holds order/reservation/stock locks and releases the validated reservations
 * in this same transaction. No override approval is fabricated for reserved stock.
 */
export async function addReservedSaleLine(
  db: ScopedDb,
  scope: LedgerScope,
  input: Omit<AddSaleLineInput, 'override' | 'scannedPack' | 'expectedGrossMinor'>,
  reservation: ReservedSaleAllocation
) {
  return addSaleLineWithAllocation(db, scope, input, reservation);
}

/**
 * DEV-27: loads the stored voucher for a line and enforces its allowlist. The
 * caller cannot set the amount, kind or approver of a voucher discount.
 *
 * DEV-819: the cashier must have re-entered their PIN; the voucher must be live (not
 * revoked, not expired, uses left); the issuer must still hold owner rights and the recorded
 * approval must still stand. One use is taken here, inside the sale transaction, with a
 * compare-and-set on the use count so concurrent redemptions cannot exceed the limit.
 */
async function voucherForRedemption(
  db: ScopedDb,
  scope: LedgerScope,
  input: AddSaleLineInput,
  medicine: {
    rx: boolean;
    otc: boolean;
    restricted: boolean;
    controlled: boolean;
    productFamily: string;
  }
) {
  if (
    input.discountKind !== undefined ||
    input.discountMinor !== undefined ||
    input.approvedByUserId !== undefined ||
    input.approvalPolicy !== undefined
  )
    throw new PharmacySaleError('VOUCHER_INVALID');
  if (input.voucherCashierPinVerified !== true) throw new PharmacySaleError('VOUCHER_PIN_REQUIRED');
  const now = new Date();
  const voucher = await db.pharmacyVoucher.findFirst({
    where: {
      id: input.voucherId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      active: true,
      revokedAt: null,
      validUntil: { gt: now },
    },
    select: {
      id: true,
      discountMinor: true,
      eligibleCategories: true,
      issuedByUserId: true,
      approvedByUserId: true,
      approvalPolicy: true,
      validUntil: true,
      maxUses: true,
      usedCount: true,
      revokedAt: true,
    },
  });
  if (
    !voucher ||
    voucher.revokedAt !== null ||
    !voucher.validUntil ||
    voucher.validUntil.getTime() <= now.getTime() ||
    voucher.usedCount >= voucher.maxUses
  )
    throw new PharmacySaleError('VOUCHER_INVALID');
  try {
    assertVoucherEligibleLine(medicine, voucher.eligibleCategories);
  } catch (error) {
    if (error instanceof VoucherScopeError) throw new PharmacySaleError('VOUCHER_CATEGORY_REFUSED');
    throw error;
  }
  let approverUserId: string;
  try {
    approverUserId = await assertVoucherIssuerRights(
      db,
      scope.organizationId,
      scope.branchId,
      voucher
    );
  } catch (error) {
    if (error instanceof VoucherIssuerRevoked) throw new PharmacySaleError('VOUCHER_INVALID');
    throw error;
  }
  const taken = await db.pharmacyVoucher.updateMany({
    where: {
      id: voucher.id,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      active: true,
      revokedAt: null,
      usedCount: voucher.usedCount,
    },
    data: { usedCount: { increment: 1 } },
  });
  if (taken.count !== 1) throw new PharmacySaleError('VOUCHER_INVALID');
  return { ...voucher, approverUserId };
}

/** DEV-956: card-terminal attempts that may have charged, or may still charge, the bill. */
export const LIVE_CARD_TERMINAL_STATUSES = [
  'CREATED',
  'SENT',
  'UNKNOWN',
  'APPROVED',
  'SETTLED',
] as const;

/** DEV-956: whether the bill has taken, or may be taking, any payment of any kind. */
export async function saleHasPaymentActivity(db: ScopedDb, scope: LedgerScope, saleId: string) {
  const [tender, attempt] = await Promise.all([
    db.pharmacyTender.findFirst({
      where: { organizationId: scope.organizationId, branchId: scope.branchId, saleId },
      select: { id: true },
    }),
    db.pharmacyCardTerminalAttempt.findFirst({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        saleId,
        status: { in: [...LIVE_CARD_TERMINAL_STATUSES] },
      },
      select: { id: true },
    }),
  ]);
  return Boolean(tender || attempt);
}

/**
 * DEV-956: clear every whole-bill share on the bill before a line is added, record it, and return
 * the amount cleared. A bill that has taken any payment keeps its prices: no line can be added.
 */
async function clearBillDiscountForNewLine(
  db: ScopedDb,
  scope: LedgerScope,
  sale: Awaited<ReturnType<typeof saleInScope>>,
  cause: 'LINE_ADDED' | 'LINE_CHANGED' | 'LINE_REMOVED' = 'LINE_ADDED'
) {
  if (await saleHasPaymentActivity(db, scope, sale.id))
    throw new PharmacySaleError('BILL_DISCOUNT_LOCKED_BY_PAYMENT');
  const shared = sale.lines.filter((row) => row.billDiscountMinor > 0);
  // DEV-966: a cash-on-delivery bill is priced by the prepaid tier when the rider collects,
  // before any tender. A tier share on top of a bill share fixes that line, so the share cannot
  // be cleared and the new line is refused in words, before anything is written.
  if (shared.some(billShareHeldByTier))
    throw new PharmacySaleError('BILL_DISCOUNT_LOCKED_BY_PREPAID_TIER');
  for (const row of shared)
    // A line that held only a bill share had no discount kind or approval of its own.
    await db.pharmacySaleLine.update({
      where: { organizationId_id: { organizationId: scope.organizationId, id: row.id } },
      data: {
        discountMinor: row.discountMinor - row.billDiscountMinor,
        billDiscountMinor: 0,
        billAllocationDiscounts: Prisma.DbNull,
        discountKind: null,
        approvalPolicy: null,
        approvedByUserId: null,
      },
    });
  const clearedMinor = shared.reduce((sum, row) => sum + row.billDiscountMinor, 0);
  await event(db, scope, sale.id, 'BILL_DISCOUNT', 'CLEARED', {
    cause,
    totalMinor: 0,
    previousTotalMinor: clearedMinor,
    lines: shared.map((row) => ({ saleLineId: row.id, discountMinor: row.billDiscountMinor })),
  });
  return clearedMinor;
}

async function addSaleLineWithAllocation(
  db: ScopedDb,
  scope: LedgerScope,
  input: AddSaleLineInput,
  reservation?: ReservedSaleAllocation,
  applyCounterPromotions = false,
  saleUnitAt?: Date,
  /**
   * DEV-977B: a changed line keeps its place on the bill (and the receipt), which is ordered by
   * when each line was first rung up. The change itself is dated by its own LINE_ADDED event.
   */
  placedAt?: Date,
  reviewedPrice?: ReviewedOfflinePrice
) {
  // #414: a sale opened while the licence was valid must not keep dispensing after it
  // lapses. Every line path (counter, controlled, offline replay, customer orders)
  // re-checks the persisted gate at dispense time, before any stock is allocated.
  await assertStoredPharmacyMayOperate(db, scope.organizationId, scope.branchId, {
    name: 'pharmacy.sale.dispense',
  });
  const replay = !reservation ? await replaySaleLine(db, scope, input) : null;
  if (replay) return replay;
  const sale = await saleInScope(db, scope, input.saleId);
  if (sale.status !== 'OPEN') throw new PharmacySaleError('INVALID_STATE');
  // Lock the sale row before allocating stock. At PostgreSQL READ COMMITTED,
  // this conditional update makes an add-line transaction serialize with a
  // concurrent void: whichever loses the row lock observes the new status and
  // rolls back before it can leave an allocation on a void sale.
  const locked = await db.pharmacySale.updateMany({
    where: {
      id: input.saleId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'OPEN',
    },
    data: { status: 'OPEN' },
  });
  if (locked.count !== 1) throw new PharmacySaleError('INVALID_STATE');
  // DEV-956: a whole-bill discount was given on the bill as it stood. A new line changes the
  // bill, so the discount is cleared (it never silently covers only some items) and the cashier
  // is told to give it again. Rolled back with the add if the add fails. The lines are read
  // again now the sale row is locked: a discount committed while this add waited for the lock
  // is seen here, never missed through the earlier read.
  const lockedSale = await saleInScope(db, scope, input.saleId);
  // A linked shop bill must keep exactly the customer's accepted basket.
  if (lockedSale.customerOrder?.shopOrder) throw new PharmacySaleError('LINE_ON_ORDER_BILL');
  const billDiscountClearedMinor = (lockedSale.lines ?? []).some((row) => row.billDiscountMinor > 0)
    ? await clearBillDiscountForNewLine(db, scope, lockedSale)
    : 0;
  if (
    !Number.isSafeInteger(input.quantity) ||
    input.quantity <= 0 ||
    !Number.isSafeInteger(input.canonicalUnitsPerSaleUnit) ||
    input.canonicalUnitsPerSaleUnit <= 0
  )
    throw new PharmacySaleError('INVALID_QUANTITY');
  const canonicalUnits = input.quantity * input.canonicalUnitsPerSaleUnit;
  if (!Number.isSafeInteger(canonicalUnits)) throw new PharmacySaleError('INVALID_QUANTITY');

  const medicine = await db.medicine.findFirst({
    where: { id: input.medicineId, organizationId: scope.organizationId, saleable: true },
  });
  if (!medicine) throw new PharmacySaleError('NOT_FOUND');
  // DEV-86: an Rx, restricted or controlled line is dispensed only inside the rule set's
  // pharmacist-presence hours, on every line path, before any stock is allocated.
  if (medicine.rx || medicine.restricted || medicine.controlled)
    await assertStoredPharmacyMayOperate(db, scope.organizationId, scope.branchId, {
      name: 'pharmacy.sale.dispense_regulated',
      requiresQualifiedPerson: true,
      requiresPharmacistPresence: true,
    });
  // DEV-830 (F05): reserved customer-order and refill lines carry a multiplier the server
  // derived from the stored lot when it reserved them; every other line is checked here.
  if (!reservation) await assertSaleUnitConversion(db, scope, input, saleUnitAt);
  // DEV-92: a scanned serial names exactly one sealed pack of one lot.
  let pack: ResolvedSerializedPack | null = null;
  let override = input.override;
  if (input.scannedPack) {
    if (reservation || input.saleUnit !== 'PACK' || input.quantity !== 1)
      throw new PharmacySaleError('INVALID_QUANTITY');
    pack = await resolveSerializedPackForSale(db, scope, {
      medicineId: input.medicineId,
      payload: input.scannedPack.payload,
    });
    if (override && override.inventoryLotId !== pack.inventoryLotId)
      throw new PharmacySerializedPackError('SERIAL_LOT_UNAVAILABLE');
    // The pack's own evidence is always what is recorded: its serial, and the manager or owner
    // approval that let it leave FEFO order. A batch override's approval does not stand in.
    const packApproval = input.scannedPack.fefoApprovalPolicy;
    override = {
      inventoryLotId: pack.inventoryLotId,
      reason: serializedPackOverrideReason(pack.serialNumber),
      approvalPolicy: packApproval
        ? `${SERIALIZED_PACK_APPROVAL_POLICY}:${packApproval}`
        : SERIALIZED_PACK_APPROVAL_POLICY,
    };
  }
  // DEV-27: a voucher is a stored record. Its eligible-category allowlist is
  // enforced here, before any stock is allocated, so a voucher never applies to
  // an Rx, OTC drug, supplement or medical-device line.
  const voucher = input.voucherId ? await voucherForRedemption(db, scope, input, medicine) : null;
  const allocationInput = {
    medicineId: input.medicineId,
    ...(input.shelfLabelLotId ? { expectedInventoryLotId: input.shelfLabelLotId } : {}),
    requiredUnits: canonicalUnits,
    counterSale: reservation
      ? undefined
      : {
          id: input.saleId,
          unit: input.saleUnit,
          unitsPerSaleUnit: input.canonicalUnitsPerSaleUnit,
          // Offline replay carries the signed sale time and must keep its original lot and shelf.
          offlineReplay: saleUnitAt !== undefined,
          allowPackRebalance:
            saleUnitAt === undefined &&
            input.saleUnit === 'PACK' &&
            medicine.otc &&
            !medicine.rx &&
            !medicine.restricted &&
            !medicine.controlled &&
            !medicine.highAlert &&
            !medicine.lasa,
        },
    at: new Date(),
    idempotencyKeyPrefix: `sale:${input.idempotencyKey}`,
    override,
    // T3e: the line's level, size and kind decide which lots may serve it
    // (`saleLineLotFits`); a mis-sized lot serves only its own sealed pack.
    canonicalUnitsPerSaleUnit: input.canonicalUnitsPerSaleUnit,
    packLevelId: input.packLevelId,
    saleUnit: input.saleUnit,
  };
  const allocation = reservation
    ? await allocateReservedForSale(db, scope, allocationInput, input.packLevelId, reservation)
    : await allocateForSale(db, scope, allocationInput);
  const lots = await db.pharmacyInventoryLot.findMany({
    where: {
      id: { in: allocation.allocations.map((a) => a.inventoryLotId) },
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
    include: { batch: { select: { batchNumber: true } } },
  });
  const lotById = new Map(lots.map((lot) => [lot.id, lot]));
  if (pack) {
    // The whole line must come out of the scanned pack's own lot, as one sealed pack.
    const pinned = pack.inventoryLotId;
    if (
      allocation.allocations.some(
        (part) =>
          part.inventoryLotId !== pinned ||
          lotById.get(part.inventoryLotId)?.unitsPerPack !== input.canonicalUnitsPerSaleUnit
      )
    )
      throw new PharmacySerializedPackError('SERIAL_LOT_UNAVAILABLE');
    // DEV-843: a scanned pack is not an approval. When its lot is not FEFO's choice the
    // allocation records an override, and that needs a verified manager or owner PIN.
    // The sale transaction rolls back everything allocated above.
    if (allocation.overrideId && !input.scannedPack?.fefoApprovalPolicy)
      throw new PharmacySerializedPackError('SERIAL_FEFO_APPROVAL_REQUIRED');
  }
  // MED-08: price each lot with the rounding increment of its own
  // (pack level, batch) MRP rule, exactly as the counter quoted it.
  const mrpRules = lots.length
    ? await db.medicinePackMrp.findMany({
        where: {
          organizationId: scope.organizationId,
          // DEV-853: a lot with no recorded batch has no batch-specific rule.
          OR: lots.flatMap((lot) =>
            lot.batch.batchNumber === null
              ? []
              : [{ packLevelId: lot.packLevelId, batchReference: lot.batch.batchNumber }]
          ),
        },
        select: { packLevelId: true, batchReference: true, roundingIncrementMinor: true },
      })
    : [];
  let ceiling = 0,
    costMinor = 0;
  const pricedAllocations: { units: number; unitPriceMinor: number }[] = [];
  for (const part of allocation.allocations) {
    const lot = lotById.get(part.inventoryLotId);
    if (!lot) throw new PharmacySaleError('NOT_FOUND');
    if (
      reviewedPrice &&
      (reviewedPrice.id !== lot.id || reviewedPrice.unitsPerPack !== lot.unitsPerPack)
    )
      throw new PharmacySaleError('INVALID_PRICE');
    const price = priceFromLot({
      printedMrpMinor: reviewedPrice?.printedMrpMinor ?? lot.printedMrpMinor,
      canonicalUnitsInPack: lot.unitsPerPack,
      canonicalUnitsPerSaleUnit: input.canonicalUnitsPerSaleUnit,
      roundingIncrementMinor:
        reviewedPrice?.roundingIncrementMinor ??
        mrpRoundingIncrementForLot(mrpRules, {
          packLevelId: lot.packLevelId,
          batchNumber: lot.batch.batchNumber,
        }),
    });
    // An accepted shop quote may carry an effective branch price below the lot MRP.
    // Keep that unit price on the bill and its allocations, never above the counter ceiling.
    const shopPrice = reservation?.shop?.unitPriceMinor;
    if (
      shopPrice !== undefined &&
      (!Number.isSafeInteger(shopPrice) ||
        shopPrice <= 0 ||
        shopPrice > price.unitPriceMinor ||
        lot.unitsPerPack !== input.canonicalUnitsPerSaleUnit)
    )
      throw new PharmacySaleError('LINE_PRICE_CHANGED');
    pricedAllocations.push({
      units: part.units,
      unitPriceMinor: shopPrice ?? price.unitPriceMinor,
    });
    ceiling = Math.max(ceiling, price.proRataCeilingMinor);
    costMinor += lot.unitCostMinor * part.units;
  }
  const { grossMinor, unitPriceMinor, allocationGrossMinors } = priceMixedLotAllocation(
    pricedAllocations,
    input.quantity,
    input.canonicalUnitsPerSaleUnit
  );
  if (reviewedPrice && grossMinor !== reviewedPrice.lineTotalMinor)
    throw new PharmacySaleError('INVALID_PRICE');
  const regulated = medicine.rx || medicine.restricted || medicine.controlled;
  if (input.expectedGrossMinor !== undefined && input.expectedGrossMinor !== grossMinor)
    throw new PharmacySaleError('LINE_PRICE_CHANGED');
  // #727: priced after allocation has finished waiting for its stock locks. A voucher,
  // manual discount or complimentary line is never combined with an automatic promotion.
  const promotionEvaluatedAt = new Date();
  const promotionCandidate =
    applyCounterPromotions && !voucher && !input.discountKind && !input.discountMinor;
  // DEV-66: an automatic offer that would breach the branch's minimum margin or the owner's
  // maximum discount is skipped, never allowed to block an otherwise valid full-price sale.
  const promotionLimits = promotionCandidate ? await readDiscountLimits(db, scope) : null;
  const marginFloorMinor = promotionLimits
    ? minimumPriceForMargin(costMinor, promotionLimits.minMarginBps)
    : costMinor;
  const promotionFloorMinor = promotionLimits
    ? Math.max(
        marginFloorMinor,
        grossMinor - maxDiscountMinorFor(grossMinor, promotionLimits.maxDiscountBps)
      )
    : costMinor;
  const pricePromotion = (floorMinor: number, maxDiscountBps?: number) =>
    priceCounterPromotion(db, scope, {
      medicineId: input.medicineId,
      regulated,
      grossMinor,
      costMinor: floorMinor,
      maxDiscountBps,
      at: promotionEvaluatedAt,
    });
  const promotion = promotionLimits
    ? await pricePromotion(promotionFloorMinor, promotionLimits.maxDiscountBps)
    : null;
  // DEV-66: a promotion skipped only because of the owner's maximum is never silent: the
  // counter tells the cashier why the line sold at full price.
  const promotionNotice: PharmacyDiscountNotice | undefined =
    promotionLimits &&
    !promotion &&
    promotionFloorMinor > marginFloorMinor &&
    (await pricePromotion(marginFloorMinor))
      ? 'PROMOTION_ABOVE_MAXIMUM'
      : undefined;
  const discountMinor = voucher
    ? Math.min(voucher.discountMinor, grossMinor)
    : (promotion?.discountMinor ?? input.discountMinor ?? 0);
  const discountKind = voucher
    ? ('VOUCHER' as const)
    : promotion
      ? ('PROMOTION' as const)
      : input.discountKind;
  const approvedByUserId = voucher
    ? voucher.approverUserId
    : (promotion?.promotion.createdByUserId ?? input.approvedByUserId);
  const approvalPolicy = voucher
    ? `voucher:${voucher.id}`
    : promotion
      ? promotionApprovalPolicy(promotion.promotion.id)
      : input.approvalPolicy;
  // DEV-66: every discounted line (manual, promotion or voucher) must keep the branch's
  // configured minimum margin and stay within the owner's maximum discount.
  const limits =
    discountMinor > 0
      ? (promotionLimits ?? (await readDiscountLimits(db, scope)))
      : { minMarginBps: 0, maxDiscountBps: 0 };
  validateDiscount({
    minMarginBps: limits.minMarginBps,
    maxDiscountBps: limits.maxDiscountBps,
    regulated,
    discountMinor,
    grossMinor,
    costMinor,
    approvedByUserId,
    approvalPolicy,
  });
  const line = await db.pharmacySaleLine.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      saleId: input.saleId,
      medicineId: input.medicineId,
      presentationId: input.presentationId,
      packLevelId: input.packLevelId,
      saleUnit: input.saleUnit,
      quantity: input.quantity,
      canonicalUnitsPerSaleUnit: input.canonicalUnitsPerSaleUnit,
      canonicalUnits,
      unitPriceMinor,
      grossMinor,
      proRataCeilingMinor: ceiling,
      unitCostMinor: Math.ceil(costMinor / input.quantity),
      discountKind,
      discountMinor,
      voucherId: voucher?.id ?? null,
      approvalPolicy,
      approvedByUserId,
      promotionId: promotion?.promotion.id,
      promotionName: promotion?.promotion.name,
      idempotencyKey: input.idempotencyKey,
      ...(placedAt ? { createdAt: placedAt } : {}),
    },
  });
  const allocationDiscountMinors = apportionDiscount(discountMinor, allocationGrossMinors);
  await Promise.all(
    allocation.allocations.map((part, index) =>
      db.pharmacySaleLineAllocation.create({
        data: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          saleLineId: line.id,
          inventoryLotId: part.inventoryLotId,
          stockLocationId: part.stockLocationId,
          canonicalUnits: part.units,
          grossMinor: allocationGrossMinors[index]!,
          discountMinor: allocationDiscountMinors[index]!,
          stockMovementId: allocation.movementIds[index]!,
        },
      })
    )
  );
  if (pack) {
    await claimSoldPackSerial(db, scope, pack, {
      saleId: input.saleId,
      saleLineId: line.id,
      inventoryLotId: pack.inventoryLotId,
    });
  }
  await event(db, scope, sale.id, 'LINE_ADDED', undefined, {
    saleLineId: line.id,
    ...(promotion
      ? {
          promotionId: promotion.promotion.id,
          promotionName: promotion.promotion.name,
          discountMinor,
          approvedByUserId: promotion.promotion.createdByUserId,
          effectiveFrom: promotion.promotion.effectiveFrom.toISOString(),
          effectiveTo: promotion.promotion.effectiveTo.toISOString(),
          benefitBasisPoints: promotion.promotion.benefitBasisPoints,
          benefitMinor: promotion.promotion.benefitMinor,
          evaluatedAt: promotionEvaluatedAt.toISOString(),
        }
      : {}),
  });
  return {
    line,
    allocation,
    replayed: false,
    ...(promotionNotice ? { promotionNotice } : {}),
    ...(billDiscountClearedMinor ? { billDiscountClearedMinor } : {}),
  };
}

/**
 * DEV-977B: a counter line is changed (quantity or sale unit) or taken off an open, unpaid
 * bill. Allocation rows and stock movements are append-only, so a line is never edited or
 * deleted in place: it is taken off the bill onto its own one-line VOID record, its stock is
 * reversed, and (for a change) a new line is added through `addSaleLineWithAllocation` with
 * every rule of adding a line: licence and pharmacist-presence gates, the sale-unit check,
 * FEFO allocation and stock sufficiency, pricing, automatic promotions, discount limits.
 * Every reader of the bill (totals, payment, receipt, returns, reports) then sees only the
 * lines still on it. The record names the bill and the line, and when goods came off the bill
 * (a removal, or a change to fewer units) it carries a VOIDED event, so it is in the day's
 * void evidence like any other void.
 */
export type SaleLineChangeRequest = {
  saleId: string;
  saleLineId: string;
  idempotencyKey: string;
  /** DEV-821: a counter user changes only a bill they created unless a manager or owner. */
  actorIsManager: boolean;
  /**
   * DEV-958B: the counter's cash-shift gate, asked under the bill's row lock. On a branch that
   * runs shifts it refuses between shifts and for a bill whose shift has closed, exactly as a
   * payment is refused, and returns the open shift the change happens in (null without shifts),
   * which the void records so the shift report counts it once.
   */
  cashShift: (bill: { createdAt: Date; createdByUserId: string }) => Promise<string | null>;
};

export type SaleLineNewUnit = {
  packLevelId: string;
  saleUnit: 'PACK' | 'STRIP' | 'UNIT';
  quantity: number;
  canonicalUnitsPerSaleUnit: number;
};

type LineChangeCause = 'LINE_CHANGED' | 'LINE_REMOVED';

/** DEV-977B: the line keys a customer order's or refill's checkout gives the lines it adds. */
const ORDER_LINE_KEY = /^(customer-order|refill-cycle):/;

/** The removal record written for this request key, if a committed attempt already made it. */
async function lineChangeRecord(db: ScopedDb, scope: LedgerScope, idempotencyKey: string) {
  // DEV-1004: written with the predicate of the partial index on line-change events (migration
  // 20261118127000). Under row-level security the index narrows to this organisation and branch,
  // and the key is checked over the branch's line-change events only, never every sale event.
  const [record] = await db.$queryRaw<{ saleId: string; payload: Prisma.JsonValue }[]>(Prisma.sql`
    SELECT "saleId", "payload" FROM "pharmacy_sale_events"
     WHERE "organizationId" = ${scope.organizationId} AND "branchId" = ${scope.branchId}
       AND "kind" = 'CREATED' AND ("payload"->>'lineChangeKey') = ${idempotencyKey}
     LIMIT 1`);
  return record ?? null;
}

type LineChangePayload = {
  cause: LineChangeCause;
  fromSaleId: string;
  saleLineId: string;
  lineChangeKey: string;
  /** DEV-958B: the open cash shift the change happened in, on a branch that runs shifts. */
  shiftId?: string;
};

function lineChangePayload(value: Prisma.JsonValue): LineChangePayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { cause, fromSaleId, saleLineId, lineChangeKey } = value as Record<string, unknown>;
  if (
    (cause !== 'LINE_CHANGED' && cause !== 'LINE_REMOVED') ||
    typeof fromSaleId !== 'string' ||
    typeof saleLineId !== 'string' ||
    typeof lineChangeKey !== 'string'
  )
    return null;
  return { cause, fromSaleId, saleLineId, lineChangeKey };
}

/**
 * Locks the open bill, then reads the line and refuses everything a change may not touch.
 * Returns the locked bill and the line.
 */
async function lockLineForChange(
  db: ScopedDb,
  scope: LedgerScope,
  input: SaleLineChangeRequest,
  cause: LineChangeCause
) {
  const sale = await saleInScope(db, scope, input.saleId);
  if (sale.status !== 'OPEN') throw new PharmacySaleError('INVALID_STATE');
  // The same row lock adding a line takes: a concurrent payment, add, change or void of this
  // bill waits here, and whichever loses sees the bill as the winner left it.
  const locked = await db.pharmacySale.updateMany({
    where: {
      id: input.saleId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'OPEN',
    },
    data: { status: 'OPEN' },
  });
  if (locked.count !== 1) throw new PharmacySaleError('INVALID_STATE');
  const lockedSale = await saleInScope(db, scope, input.saleId);
  if (!input.actorIsManager && lockedSale.createdByUserId !== scope.actorId)
    throw new PharmacySaleError('NOT_BILL_OWNER');
  const line = lockedSale.lines.find((row) => row.id === input.saleLineId);
  if (!line) throw new PharmacySaleError('NOT_FOUND');
  if (cause === 'LINE_CHANGED' && line.packCheckBlocked)
    throw new PharmacySaleError('PACK_CHECK_REQUIRED');
  const shiftId = await input.cashShift(lockedSale);
  if (await saleHasPaymentActivity(db, scope, input.saleId))
    throw new PharmacySaleError('LINE_LOCKED_BY_PAYMENT');
  // A customer order's or refill's checkout opens the bill and adds the lines it reserved under
  // keys only the server sets (customer-ordering.ts, refill-subscriptions.ts). The line keys are
  // read from the bill itself, so the refusal never depends on who may see the order rows.
  const saleWhere = { organizationId: scope.organizationId, branchId: scope.branchId };
  const [order, refillCycle, offlineCommand] = await Promise.all([
    db.pharmacyCustomerOrder.findFirst({
      where: { ...saleWhere, counterSaleId: input.saleId },
      select: { id: true },
    }),
    db.pharmacyRefillSubscriptionCycle.findFirst({
      where: { ...saleWhere, counterSaleId: input.saleId },
      select: { id: true },
    }),
    db.pharmacyOfflineCommand.findFirst({
      where: { ...saleWhere, serverRef: input.saleId },
      select: { id: true },
    }),
  ]);
  if (
    order ||
    refillCycle ||
    lockedSale.lines.some((row) => ORDER_LINE_KEY.test(row.idempotencyKey))
  )
    throw new PharmacySaleError('LINE_ON_ORDER_BILL');
  if (offlineCommand) throw new PharmacySaleError('LINE_ON_OFFLINE_SALE');
  // A prepaid tier priced this line; its evidence is frozen (DEV-966).
  if (line.tierDiscountMinor > 0)
    throw new PharmacySaleError('BILL_DISCOUNT_LOCKED_BY_PREPAID_TIER');
  const where = { organizationId: scope.organizationId, saleLineId: line.id };
  const [review, followUp, substitution, serial, movements] = await Promise.all([
    db.pharmacyPharmacistReviewItem.findFirst({ where, select: { id: true } }),
    db.pharmacyEmergencyRxFollowUp.findFirst({ where, select: { id: true } }),
    db.pharmacySubstitutionRecord.findFirst({ where, select: { id: true } }),
    db.pharmacySoldPackSerial.findFirst({ where, select: { id: true } }),
    db.pharmacyStockMovement.findMany({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        id: { in: (await lineAllocations(db, scope, line.id)).map((row) => row.stockMovementId) },
      },
      select: { id: true, allocationOverrideId: true },
    }),
  ]);
  if (
    line.medicine.controlled ||
    line.prescriptionLineId !== null ||
    review ||
    followUp ||
    substitution ||
    serial
  )
    throw new PharmacySaleError('LINE_HAS_DISPENSING_RECORD');
  const overridden = movements.some((movement) => movement.allocationOverrideId !== null);
  // A changed line is priced again from its new quantity. An approval given for the old
  // quantity (a manual discount, a voucher, a batch override) does not carry over.
  if (
    cause === 'LINE_CHANGED' &&
    (overridden ||
      line.voucherId !== null ||
      (line.discountMinor - line.billDiscountMinor > 0 && line.promotionId === null))
  )
    throw new PharmacySaleError('LINE_CHANGE_NEEDS_READD');
  return { sale: lockedSale, line, shiftId };
}

async function lineAllocations(db: ScopedDb, scope: LedgerScope, saleLineId: string) {
  return db.pharmacySaleLineAllocation.findMany({
    where: { organizationId: scope.organizationId, branchId: scope.branchId, saleLineId },
    orderBy: { createdAt: 'asc' },
    select: { stockMovementId: true },
  });
}

/**
 * Takes the line off the bill onto its own VOID record and gives its stock back. The caller
 * holds the bill's row lock and has cleared any whole-bill discount.
 */
async function takeLineOffBill(
  db: ScopedDb,
  scope: LedgerScope,
  sale: { id: string },
  line: { id: string; voucherId: string | null; canonicalUnits: number },
  input: { idempotencyKey: string; cause: LineChangeCause; reason: string; shiftId: string | null }
) {
  const record = await db.pharmacySale.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      createdByUserId: scope.actorId,
      status: 'VOID',
    },
  });
  await db.pharmacySaleLine.update({
    where: { organizationId_id: { organizationId: scope.organizationId, id: line.id } },
    data: { saleId: record.id },
  });
  // DEV-819: a voucher use goes back when its line comes off an unpaid bill, as on a void.
  if (line.voucherId)
    await db.pharmacyVoucher.updateMany({
      where: {
        id: line.voucherId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        usedCount: { gte: 1 },
      },
      data: { usedCount: { decrement: 1 } },
    });
  const allocations = await lineAllocations(db, scope, line.id);
  await reverseMovements(db, scope, {
    movementIds: allocations.map((allocation) => allocation.stockMovementId),
    reason: input.reason,
    at: new Date(),
  });
  const payload: LineChangePayload = {
    cause: input.cause,
    fromSaleId: sale.id,
    saleLineId: line.id,
    lineChangeKey: input.idempotencyKey,
    ...(input.shiftId ? { shiftId: input.shiftId } : {}),
  };
  await event(db, scope, record.id, 'CREATED', input.reason, payload);
  // The line as it now stands (any whole-bill share was cleared before it moved).
  const moved = await db.pharmacySaleLine.findFirstOrThrow({
    where: { organizationId: scope.organizationId, id: line.id },
    select: { grossMinor: true, discountMinor: true },
  });
  return { record, netMinor: moved.grossMinor - moved.discountMinor };
}

/**
 * The VOIDED event of a line-change record: written when goods came off the bill, with the value
 * that came off (`voidedMinor`), which the day's void evidence counts (cash-close check), and
 * (DEV-958B) the open shift it happened in, whose report counts it.
 */
async function voidLineChangeRecord(
  db: ScopedDb,
  scope: LedgerScope,
  recordId: string,
  input: {
    cause: LineChangeCause;
    fromSaleId: string;
    saleLineId: string;
    voidedMinor: number;
    reason: string;
    shiftId: string | null;
    replacementSaleLineId?: string;
  }
) {
  await event(db, scope, recordId, 'VOIDED', input.reason, {
    cause: input.cause,
    fromSaleId: input.fromSaleId,
    saleLineId: input.saleLineId,
    voidedMinor: Math.max(0, input.voidedMinor),
    ...(input.shiftId ? { shiftId: input.shiftId } : {}),
    ...(input.replacementSaleLineId ? { replacementSaleLineId: input.replacementSaleLineId } : {}),
  });
}

/** DEV-977B: takes one line off an open, unpaid counter bill. */
export async function removeSaleLine(
  db: ScopedDb,
  scope: LedgerScope,
  input: SaleLineChangeRequest
) {
  await lockSaleLineKey(db, scope, input.idempotencyKey);
  const previous = await lineChangeRecord(db, scope, input.idempotencyKey);
  if (previous) {
    const payload = lineChangePayload(previous.payload);
    if (
      payload?.cause !== 'LINE_REMOVED' ||
      payload.fromSaleId !== input.saleId ||
      payload.saleLineId !== input.saleLineId
    )
      throw new PharmacySaleError('IDEMPOTENCY_CONFLICT');
    // Never replay into another branch or bill than the one this request names.
    await saleInScope(db, scope, input.saleId);
    return { saleLineId: input.saleLineId, removed: true, replayed: true };
  }
  const { sale, line, shiftId } = await lockLineForChange(db, scope, input, 'LINE_REMOVED');
  const billDiscountClearedMinor = sale.lines.some((row) => row.billDiscountMinor > 0)
    ? await clearBillDiscountForNewLine(db, scope, sale, 'LINE_REMOVED')
    : 0;
  const reason = 'Line removed from the bill at the counter';
  const taken = await takeLineOffBill(db, scope, sale, line, {
    idempotencyKey: input.idempotencyKey,
    cause: 'LINE_REMOVED',
    reason,
    shiftId,
  });
  await voidLineChangeRecord(db, scope, taken.record.id, {
    cause: 'LINE_REMOVED',
    fromSaleId: sale.id,
    saleLineId: line.id,
    voidedMinor: taken.netMinor,
    reason,
    shiftId,
  });
  return {
    saleLineId: line.id,
    removed: true,
    replayed: false,
    ...(billDiscountClearedMinor ? { billDiscountClearedMinor } : {}),
  };
}

/** Price an existing line under the same owner limits and batch cost floors as a new line. */
export async function discountBillLine(
  db: ScopedDb,
  scope: LedgerScope,
  input: SaleLineChangeRequest & {
    discount: BillDiscountRequest;
    approval: { approvedByUserId: string; approvalPolicy: string };
    confirmApproval: () => Promise<void>;
  }
) {
  const request = { saleLineId: input.saleLineId, discount: input.discount };
  const eventId =
    'discount_' +
    createHash('sha256')
      .update(
        canonicalJson([
          scope.organizationId,
          scope.branchId,
          scope.actorId,
          input.saleId,
          input.idempotencyKey,
        ])
      )
      .digest('hex');
  await lockSaleLineKey(db, scope, eventId);
  const prior = await db.pharmacySaleEvent.findFirst({
    where: {
      id: eventId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      saleId: input.saleId,
      kind: 'LINE_DISCOUNT',
    },
  });
  if (prior) {
    const payload = prior.payload as { request?: unknown; discountMinor?: number };
    if (
      canonicalJson(payload.request) !== canonicalJson(request) ||
      typeof payload.discountMinor !== 'number'
    )
      throw new PharmacySaleError('IDEMPOTENCY_CONFLICT');
    return { discountMinor: payload.discountMinor };
  }
  const { line } = await lockLineForChange(db, scope, input, 'LINE_CHANGED');
  if (
    line.billDiscountMinor ||
    line.promotionId ||
    line.voucherId ||
    line.discountKind ||
    line.tierName
  )
    throw new PharmacySaleError('LINE_CHANGE_NEEDS_READD');
  const allocations = await db.pharmacySaleLineAllocation.findMany({
    where: { organizationId: scope.organizationId, branchId: scope.branchId, saleLineId: line.id },
    include: { lot: { select: { unitCostMinor: true } } },
    orderBy: { id: 'asc' },
  });
  const limits = await readDiscountLimits(db, scope);
  let plan;
  try {
    plan = planBillDiscount([{ ...line, allocations }], input.discount, limits);
  } catch (e) {
    if (!(e instanceof BillDiscountRefused)) throw e;
    if (e.reason === 'DISCOUNT_ABOVE_MAXIMUM')
      throw new PharmacySaleError('DISCOUNT_ABOVE_MAXIMUM');
    if (line.medicine.rx || line.medicine.restricted || line.medicine.controlled)
      throw new PharmacySaleError('REGULATED_DISCOUNT_REFUSED');
    throw new PharmacySaleError('MARGIN_GUARDRAIL');
  }
  const share = plan.shares[0];
  if (!share || share.discountMinor <= 0) throw new PharmacySaleError('INVALID_QUANTITY');
  await input.confirmApproval();
  const approval = input.approval;
  validateDiscount({
    regulated: line.medicine.rx || line.medicine.restricted || line.medicine.controlled,
    discountMinor: share.discountMinor,
    grossMinor: line.grossMinor,
    costMinor: allocations.reduce((s, a) => s + a.canonicalUnits * a.lot.unitCostMinor, 0),
    ...limits,
    approvedByUserId: approval.approvedByUserId,
    approvalPolicy: approval.approvalPolicy,
  });
  await db.pharmacySaleLine.update({
    where: { id: line.id },
    data: {
      lineAllocationDiscounts: share.allocations,
      discountMinor: share.discountMinor,
      discountKind: 'DISCOUNT',
      approvedByUserId: approval.approvedByUserId,
      approvalPolicy: approval.approvalPolicy,
    },
  });
  await db.pharmacySaleEvent.create({
    data: {
      id: eventId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      saleId: input.saleId,
      actorId: scope.actorId,
      kind: 'LINE_DISCOUNT',
      payload: {
        request,
        discountMinor: share.discountMinor,
        allocations: share.allocations,
        approvedByUserId: approval.approvedByUserId,
        approvalPolicy: approval.approvalPolicy,
      },
    },
  });
  return { discountMinor: share.discountMinor };
}

/**
 * DEV-977B: changes the quantity or sale unit of one line on an open, unpaid counter bill.
 * The old line is taken off and a new one added under the request key with every rule of
 * adding a line, so the bill's money is exactly that of a bill rung up with the new line.
 */
export async function changeSaleLine(
  db: ScopedDb,
  scope: LedgerScope,
  input: SaleLineChangeRequest & SaleLineNewUnit
) {
  if (
    !Number.isSafeInteger(input.quantity) ||
    input.quantity <= 0 ||
    !Number.isSafeInteger(input.canonicalUnitsPerSaleUnit) ||
    input.canonicalUnitsPerSaleUnit <= 0 ||
    !Number.isSafeInteger(input.quantity * input.canonicalUnitsPerSaleUnit)
  )
    throw new PharmacySaleError('INVALID_QUANTITY');
  await lockSaleLineKey(db, scope, input.idempotencyKey);
  const previous = await lineChangeRecord(db, scope, input.idempotencyKey);
  if (previous) {
    const payload = lineChangePayload(previous.payload);
    const replacement = await db.pharmacySaleLine.findFirst({
      where: { organizationId: scope.organizationId, idempotencyKey: input.idempotencyKey },
    });
    if (
      payload?.cause !== 'LINE_CHANGED' ||
      payload.fromSaleId !== input.saleId ||
      payload.saleLineId !== input.saleLineId ||
      !replacement ||
      replacement.branchId !== scope.branchId ||
      replacement.saleId !== input.saleId ||
      replacement.packLevelId !== input.packLevelId ||
      replacement.saleUnit !== input.saleUnit ||
      replacement.quantity !== input.quantity ||
      replacement.canonicalUnitsPerSaleUnit !== input.canonicalUnitsPerSaleUnit
    )
      throw new PharmacySaleError('IDEMPOTENCY_CONFLICT');
    return { line: replacement, replacedSaleLineId: input.saleLineId, replayed: true };
  }
  // A key that already added a line (an add, not a change) is never reused for a change.
  const keyTaken = await db.pharmacySaleLine.findFirst({
    where: { organizationId: scope.organizationId, idempotencyKey: input.idempotencyKey },
    select: { id: true },
  });
  if (keyTaken) throw new PharmacySaleError('IDEMPOTENCY_CONFLICT');
  const { sale, line, shiftId } = await lockLineForChange(db, scope, input, 'LINE_CHANGED');
  if (
    line.packLevelId === input.packLevelId &&
    line.saleUnit === input.saleUnit &&
    line.quantity === input.quantity &&
    line.canonicalUnitsPerSaleUnit === input.canonicalUnitsPerSaleUnit
  )
    return { line, replacedSaleLineId: null, replayed: false, unchanged: true };
  const billDiscountClearedMinor = sale.lines.some((row) => row.billDiscountMinor > 0)
    ? await clearBillDiscountForNewLine(db, scope, sale, 'LINE_CHANGED')
    : 0;
  const newUnits = input.quantity * input.canonicalUnitsPerSaleUnit;
  // Every balance the reversal writes and the new allocation draws from, locked first in the
  // global order, so a concurrent sale of the same medicine cannot deadlock with this change.
  await lockMedicineBalances(db, scope, line.medicineId);
  const reason = 'Line quantity or unit changed at the counter';
  const taken = await takeLineOffBill(db, scope, sale, line, {
    idempotencyKey: input.idempotencyKey,
    cause: 'LINE_CHANGED',
    reason,
    shiftId,
  });
  const added = await addSaleLineWithAllocation(
    db,
    scope,
    {
      saleId: input.saleId,
      medicineId: line.medicineId,
      presentationId: line.presentationId,
      packLevelId: input.packLevelId,
      saleUnit: input.saleUnit,
      quantity: input.quantity,
      canonicalUnitsPerSaleUnit: input.canonicalUnitsPerSaleUnit,
      idempotencyKey: input.idempotencyKey,
    },
    undefined,
    true,
    undefined,
    line.createdAt
  );
  // Goods came off the bill only when the new line holds fewer units; the void counts the value
  // that came off, never the whole old line.
  if (newUnits < line.canonicalUnits)
    await voidLineChangeRecord(db, scope, taken.record.id, {
      cause: 'LINE_CHANGED',
      fromSaleId: sale.id,
      saleLineId: line.id,
      voidedMinor: taken.netMinor - (added.line.grossMinor - added.line.discountMinor),
      reason,
      shiftId,
      replacementSaleLineId: added.line.id,
    });
  return {
    line: added.line,
    replacedSaleLineId: line.id,
    replayed: false,
    ...('promotionNotice' in added && added.promotionNotice
      ? { promotionNotice: added.promotionNotice }
      : {}),
    ...(billDiscountClearedMinor ? { billDiscountClearedMinor } : {}),
  };
}

/**
 * DEV-821: who is changing a bill's status, decided by the caller. Required on every
 * call, so no caller can void without stating it. A counter user may void only a
 * bill they created unless they are a manager or owner. A failed delivery or uncollected
 * order may void its own linked sale after the order workflow authorizes the action.
 */
export type SaleTransitionAuthority =
  | { kind: 'COUNTER'; actorIsManager: boolean }
  | { kind: 'FAILED_DELIVERY_RETURN' }
  | { kind: 'UNCOLLECTED_ORDER' };

function mayVoidSale(
  authority: SaleTransitionAuthority | undefined,
  sale: { createdByUserId: string },
  scope: LedgerScope
) {
  if (authority?.kind === 'FAILED_DELIVERY_RETURN' || authority?.kind === 'UNCOLLECTED_ORDER')
    return true;
  if (authority?.kind !== 'COUNTER') return false;
  return authority.actorIsManager || sale.createdByUserId === scope.actorId;
}

export async function changeSaleStatus(
  db: ScopedDb,
  scope: LedgerScope,
  saleId: string,
  action: 'hold' | 'resume' | 'convertQuotation' | 'void',
  authority: SaleTransitionAuthority,
  reason?: string,
  controlledWitness?: ControlledRestorationPin,
  /** DEV-508: structured detail kept on the status event, e.g. a void's reason code. */
  eventPayload?: Prisma.InputJsonValue
) {
  const sale = await saleInScope(db, scope, saleId);
  // Only the order workflow can return this stock, including a refused delivery
  // still physically in the runner's custody.
  if (authority?.kind === 'COUNTER' && sale.customerOrder?.shopOrder)
    throw new PharmacySaleError('LINE_ON_ORDER_BILL');
  // DEV-821: fails closed. A void releases the bill's stock, so a missing or
  // insufficient authority is refused before the bill is claimed.
  if (action === 'void' && !mayVoidSale(authority, sale, scope))
    throw new PharmacySaleError('NOT_BILL_OWNER');
  // DEV-623: a HELD bill can be voided directly. Resuming needs a licence valid
  // now, so a held bill must not need resuming to release the stock it holds.
  const transitions = {
    hold: [['OPEN'], 'HELD', 'HELD'],
    resume: [['HELD'], 'OPEN', 'RESUMED'],
    convertQuotation: [['QUOTATION'], 'OPEN', 'QUOTATION_CONVERTED'],
    void: [['OPEN', 'HELD'], 'VOID', 'VOIDED'],
  } as const;
  const [allowed, to, kind] = transitions[action];
  const from = sale.status;
  if (!allowed.some((status) => status === from)) throw new PharmacySaleError('INVALID_STATE');
  // #414: re-opening a held sale or a quotation for selling is a sale-time act, so it
  // needs a licence valid now. Hold and void stay available to wind a sale down.
  if (to === 'OPEN')
    await assertStoredPharmacyMayOperate(db, scope.organizationId, scope.branchId, {
      name: `pharmacy.sale.${action}`,
    });
  const witness =
    action === 'void' && sale.lines.some((line) => line.medicine.controlled)
      ? await controlledSaleRestorationWitness(db, scope, controlledWitness)
      : undefined;
  const claimed = await db.pharmacySale.updateMany({
    where: {
      id: saleId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: from,
    },
    data: { status: to },
  });
  if (claimed.count !== 1) throw new PharmacySaleError('INVALID_STATE');

  if (action === 'void') {
    // An add or removal may have committed while the claim waited for the sale row.
    // Count only the lines still on this bill. A new controlled line without a witness
    // requires a retry. PIN checks must precede the sale lock (DEV-825). The router
    // catches a refused PIN inside the transaction, which would commit the void here.
    const lockedSale = await db.pharmacySale.findFirst({
      where: { id: saleId, organizationId: scope.organizationId, branchId: scope.branchId },
      select: {
        lines: { select: { voucherId: true, medicine: { select: { controlled: true } } } },
      },
    });
    if (!lockedSale) throw new PharmacySaleError('CROSS_BRANCH_REFERENCE');
    if (!witness && lockedSale.lines.some((line) => line.medicine.controlled))
      throw new PharmacySaleError('INVALID_STATE');

    // DEV-623: a split payment leaves a bill OPEN (and it can then be held), so a
    // void must not strand money taken on it. Every tender is refunded first, on
    // the refund path's own manager/owner gate. Read after the claim: the sale
    // row is locked, so a tender that committed earlier is seen here and a later
    // one finds the bill no longer OPEN. A refusal rolls the claim back.
    // DEV-764: a points tender is not money taken: the void releases it below instead, so it
    // never needs a money refund (or refund authority) first.
    const tenders = await db.pharmacyTender.findMany({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        saleId,
        type: { not: 'LOYALTY' },
      },
      select: {
        id: true,
        type: true,
        provider: true,
        amountMinor: true,
        refunds: { select: { id: true, amountMinor: true } },
      },
    });
    const reversed = await reversedTenderRefundIds(
      db,
      scope,
      tenders.filter((t) => t.type === 'CARD').flatMap((t) => t.refunds)
    );
    const unrefunded = (tender: (typeof tenders)[number]) =>
      tender.amountMinor -
      tender.refunds
        .filter((r) => !reversed.has(r.id))
        .reduce((refunded, refund) => refunded + refund.amountMinor, 0);
    const unrefundedMinor = tenders.reduce((total, tender) => total + unrefunded(tender), 0);
    // DEV-743: a card-terminal charge cannot be refunded here (it goes back through the
    // provider), so the void names that instead of sending the cashier to a refund that refuses.
    if (
      await anyCardTerminalTender(
        db,
        scope,
        tenders.filter((tender) => unrefunded(tender) > 0)
      )
    )
      throw new PharmacySaleError('BILL_HAS_CARD_TERMINAL_PAYMENT');
    if (unrefundedMinor > 0) throw new PharmacySaleError('BILL_HAS_PAYMENTS');
    await releaseVoidedSaleRedemptions(db, scope, saleId);
    // DEV-819: a voided unpaid bill gives back the voucher uses its lines took. The sale row is
    // claimed above, so this runs once per void.
    const voucherUses = new Map<string, number>();
    for (const line of lockedSale.lines)
      if (line.voucherId)
        voucherUses.set(line.voucherId, (voucherUses.get(line.voucherId) ?? 0) + 1);
    for (const [voucherId, uses] of voucherUses)
      await db.pharmacyVoucher.updateMany({
        where: {
          id: voucherId,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          usedCount: { gte: uses },
        },
        data: { usedCount: { decrement: uses } },
      });
    const allocations = await db.pharmacySaleLineAllocation.findMany({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        saleLine: { saleId },
      },
      orderBy: { createdAt: 'asc' },
      select: { stockMovementId: true },
    });
    // DEV-825: a controlled void writes the register, so it takes the register
    // lock before the reversals lock any balance (stock-lock-order.ts).
    if (witness) await lockRegister(db, scope.organizationId, scope.branchId);
    const reversals = await reverseMovements(db, scope, {
      movementIds: allocations.map((allocation) => allocation.stockMovementId),
      reason: reason ?? 'Sale voided',
      at: new Date(),
    });
    const movements = await db.pharmacyStockMovement.findMany({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        id: { in: allocations.map((allocation) => allocation.stockMovementId) },
      },
      select: { id: true, quantityUnits: true },
    });
    await appendControlledRestorations(db, {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      recordedByUserId: scope.actorId,
      witness,
      reason: reason ?? 'Sale voided',
      lines: movements.map((movement) => ({
        sourceMovementId: movement.id,
        restorationMovementId: reversals.find((row) => row.reversesMovementId === movement.id)!.id,
        quantityCanonicalUnits: -movement.quantityUnits,
        restoreSellable: true,
      })),
    });
    await releaseSoldPackSerials(db, scope, saleId);
  }

  await event(db, scope, saleId, kind, reason, eventPayload);
  // A voided sale gives back the prescription quantity its fills used. This runs after the VOIDED
  // event: the database accepts a reversal only for a void sale, by the actor on that event.
  if (action === 'void') await reverseSaleFills(db, scope, saleId);
  return saleInScope(db, scope, saleId);
}

/** Cumulative rounding ensures partial returns sum to the original net line value. */
export function returnedLineValue(
  line: {
    quantity: number;
    unitPriceMinor: number;
    grossMinor?: number;
    discountMinor: number;
    canonicalUnits: number;
    returnLines?: {
      canonicalUnits: number;
      grossMinor?: number | null;
      discountMinor?: number | null;
    }[];
    unidentifiedReturnHolds?: {
      canonicalUnits: number;
      grossMinor?: number | null;
      discountMinor?: number | null;
    }[];
  },
  units: number
) {
  if (line.returnLines && line.unidentifiedReturnHolds) return returnedMoney(line).netMinor;
  return Math.floor(
    (((line.grossMinor ?? line.quantity * line.unitPriceMinor) - line.discountMinor) * units) /
      line.canonicalUnits
  );
}

export async function readReturnHistory(db: ScopedDb, scope: LedgerScope, saleId: string) {
  const sale = await db.pharmacySale.findFirst({
    where: {
      id: saleId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'COMPLETED',
    },
    include: {
      lines: {
        include: {
          medicine: { select: { productName: true, controlled: true } },
          // DEV-638: the pack level actually sold, so a standalone strip is not called a box.
          packLevel: { select: { level: true, parentPackLevelId: true } },
          returnLines: true,
          unidentifiedReturnHolds: true,
          allocations: { include: { lot: { include: { batch: true } } } },
        },
      },
      tenders: { include: { refunds: true, paymentPhoto: { select: { id: true } } } },
      returns: {
        include: { lines: true, unidentifiedHolds: { include: { verificationTask: true } } },
      },
    },
  });
  if (!sale) throw new PharmacySaleError('NOT_FOUND');
  const locations = await db.pharmacyStockLocation.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      active: true,
      kind: 'QUARANTINE',
    },
    select: { id: true, name: true },
  });
  const lines = sale.lines.map((line) => {
    const unidentifiedUnits = line.unidentifiedReturnHolds.reduce(
      (n, row) => n + row.canonicalUnits,
      0
    );
    const returnedUnits =
      line.returnLines.reduce((n, row) => n + row.canonicalUnits, 0) + unidentifiedUnits;
    const lots = [...new Set(line.allocations.map((row) => row.inventoryLotId))].map((lotId) => {
      const allocations = line.allocations.filter((row) => row.inventoryLotId === lotId);
      const batch = allocations[0].lot.batch;
      return {
        lotId,
        batchNumber: batch.batchNumber,
        expiresAt: batch.expiresAt,
        restockAllowed:
          batch.state === 'ACTIVE' && !hasKnownExpiryPassed(batch.expiresAt, new Date()),
        returnableUnits: Math.min(
          line.canonicalUnits - returnedUnits,
          allocations.reduce((n, row) => n + row.canonicalUnits, 0) -
            line.returnLines
              .filter((row) => row.inventoryLotId === lotId)
              .reduce((n, row) => n + row.canonicalUnits, 0)
        ),
      };
    });
    return {
      id: line.id,
      name: line.medicine.productName,
      // Controlled restorations need a fresh independent pharmacist witness PIN.
      controlled: line.medicine.controlled,
      saleUnit: line.saleUnit,
      // DEV-705: a strip cut from a standalone legacy box is stored on the box level;
      // a hierarchy strip never sits on a top level, so name the strip, not the box.
      levelLabel:
        line.saleUnit === 'STRIP' && line.packLevel?.parentPackLevelId === null
          ? 'STRIP'
          : (line.packLevel?.level ?? null),
      quantity: line.quantity,
      canonicalUnitsPerSaleUnit: line.canonicalUnitsPerSaleUnit,
      canonicalUnits: line.canonicalUnits,
      returnedUnits,
      unidentifiedUnits,
      lots,
      returnedMinor: returnedLineValue(line, returnedUnits),
      netMinor: line.grossMinor - line.discountMinor,
    };
  });
  const reversed = await reversedTenderRefundIds(
    db,
    scope,
    sale.tenders.filter((t) => t.type === 'CARD').flatMap((t) => t.refunds)
  );
  const tenders = sale.tenders.map((tender) => ({
    id: tender.id,
    type: tender.type,
    ...(paymentDetailLabel(tender) ? { paymentDetails: paymentDetailLabel(tender) } : {}),
    // DEV-863: a prepaid wallet tender is restored to the customer's balance, never paid in cash.
    prepaid: tender.provider === PREPAID_PROVIDER,
    amountMinor: tender.amountMinor,
    refundedMinor: tender.refunds
      .filter((r) => !reversed.has(r.id))
      .reduce((n, row) => n + row.amountMinor, 0),
    refunds: tender.refunds.map((row) => ({
      id: row.id,
      amountMinor: row.amountMinor,
      reason: row.reason,
      createdAt: row.createdAt,
      manualReversalRequired: row.reason.startsWith('[CASH; MANUAL REVERSAL REQUIRED]'),
    })),
  }));
  return {
    saleId: sale.id,
    receiptNumber: sale.receiptNumber,
    receiptDeviceId: sale.receiptDeviceId,
    businessDate: sale.businessDate,
    lines,
    tenders,
    locations,
    refundableMinor: Math.max(
      0,
      lines.reduce((n, row) => n + row.returnedMinor, 0) -
        tenders.reduce((n, row) => n + row.refundedMinor, 0)
    ),
    returns: sale.returns.map((row) => ({
      id: row.id,
      reason: row.reason,
      createdAt: row.createdAt,
      lines: [
        ...row.lines.map((line) => ({
          saleLineId: line.saleLineId,
          canonicalUnits: line.canonicalUnits,
          integrityDecision: line.integrityDecision,
          lotId: line.inventoryLotId,
          verificationTaskId: null as string | null,
        })),
        ...row.unidentifiedHolds.map((hold) => ({
          saleLineId: hold.saleLineId,
          canonicalUnits: hold.canonicalUnits,
          integrityDecision: `QUARANTINE: unidentified lot — pharmacist verification pending. ${hold.integrityDecision}`,
          lotId: null,
          verificationTaskId: hold.verificationTask?.id ?? null,
        })),
      ],
    })),
  };
}

type PlannedAllocation = {
  id: string;
  inventoryLotId: string;
  canonicalUnits: number;
  grossMinor?: number | null;
  discountMinor?: number | null;
};
type PlannedReturnRow = {
  inventoryLotId: string;
  canonicalUnits: number;
  grossMinor?: number | null;
  discountMinor?: number | null;
};

/**
 * How a verified-lot return splits across the sold line's allocations of that lot, and what
 * each slice is worth from its allocation's snapshotted price. Pure: returnSaleLine records
 * exactly this plan, and DEV-501's counter quotes the refund from it.
 */
export function planLotReturn<A extends PlannedAllocation>(
  line: Omit<Parameters<typeof priceReturn>[0], 'returnLines'> & {
    allocations: readonly A[];
    returnLines: readonly PlannedReturnRow[];
  },
  lotId: string,
  canonicalUnits: number
) {
  // Earlier slices of this return count as already returned when pricing later ones.
  const returnLines: PlannedReturnRow[] = [...line.returnLines];
  const priced = { ...line, returnLines };
  const consumed = new Map<string, number>();
  for (const row of returnLines)
    consumed.set(row.inventoryLotId, (consumed.get(row.inventoryLotId) ?? 0) + row.canonicalUnits);
  const moneyByAllocation = new Map(saleAllocationMoney(line).map((row) => [row.id, row]));
  const slices: Array<{
    allocation: A;
    units: number;
    money: { grossMinor: number; discountMinor: number };
  }> = [];
  let remaining = canonicalUnits;
  for (const allocation of line.allocations) {
    if (allocation.inventoryLotId !== lotId) continue;
    const used = Math.min(allocation.canonicalUnits, consumed.get(allocation.inventoryLotId) ?? 0);
    consumed.set(allocation.inventoryLotId, (consumed.get(allocation.inventoryLotId) ?? 0) - used);
    const units = Math.min(remaining, allocation.canonicalUnits - used);
    if (!units) continue;
    const charged = moneyByAllocation.get(allocation.id)!;
    const delta = (amount: number) =>
      Math.floor((amount * (used + units)) / allocation.canonicalUnits) -
      Math.floor((amount * used) / allocation.canonicalUnits);
    const discount = delta(charged.discountMinor);
    const money = priceReturn(priced, units, {
      grossMinor: delta(charged.grossMinor - charged.discountMinor) + discount,
      discountMinor: discount,
    });
    returnLines.push({
      inventoryLotId: allocation.inventoryLotId,
      canonicalUnits: units,
      ...money,
    });
    slices.push({ allocation, units, money });
    remaining -= units;
    if (!remaining) break;
  }
  return { slices, remaining };
}

/**
 * DEV-501: the refund a proposed return is worth, priced exactly as returnSaleLine would
 * snapshot it now. Read-only; the recorded return remains the source of truth.
 */
export async function quoteSaleLineReturn(
  db: ScopedDb,
  scope: LedgerScope,
  input: { saleLineId: string; lotId?: string; canonicalUnits: number }
) {
  const line = await db.pharmacySaleLine.findFirst({
    where: { id: input.saleLineId, organizationId: scope.organizationId, branchId: scope.branchId },
    include: {
      sale: { select: { status: true } },
      allocations: { orderBy: { id: 'asc' } },
      returnLines: true,
      unidentifiedReturnHolds: true,
    },
  });
  if (!line || line.sale.status !== 'COMPLETED') throw new PharmacySaleError('NOT_FOUND');
  const returned =
    line.returnLines.reduce((sum, item) => sum + item.canonicalUnits, 0) +
    line.unidentifiedReturnHolds.reduce((sum, item) => sum + item.canonicalUnits, 0);
  if (
    !Number.isSafeInteger(input.canonicalUnits) ||
    input.canonicalUnits <= 0 ||
    returned + input.canonicalUnits > line.canonicalUnits
  )
    throw new PharmacySaleError('RETURN_EXCEEDS_SOLD');
  if (!input.lotId) {
    const money = priceReturn(line, input.canonicalUnits);
    return { valueMinor: money.grossMinor - money.discountMinor };
  }
  const plan = planLotReturn(line, input.lotId, input.canonicalUnits);
  if (!plan.slices.length) throw new PharmacySaleError('CROSS_BRANCH_REFERENCE');
  if (plan.remaining) throw new PharmacySaleError('RETURN_EXCEEDS_SOLD');
  return {
    valueMinor: plan.slices.reduce(
      (sum, slice) => sum + slice.money.grossMinor - slice.money.discountMinor,
      0
    ),
  };
}

const returnGroup = Symbol('verified return group');
type ReturnGroup = {
  [returnGroup]: true;
  header?: Prisma.PharmacySaleReturnGetPayload<object>;
  returningOrder?: true;
  witness?: ControlledRestorationWitness;
};

// A failed order can span several lots. Verify the independent witness once
// for this restoration, including with single-use authenticator codes.
export async function prepareOrderReturn(
  db: ScopedDb,
  scope: LedgerScope,
  controlled: boolean,
  pin?: ControlledRestorationPin
) {
  const witness = controlled ? await controlledSaleRestorationWitness(db, scope, pin) : undefined;
  if (controlled) await lockRegister(db, scope.organizationId, scope.branchId);
  return (input: Parameters<typeof returnSaleLine>[2]) =>
    returnSaleLine(db, scope, input, { [returnGroup]: true, witness, returningOrder: true });
}

export async function returnSaleLine(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    saleLineId: string;
    controlledWitness?: ControlledRestorationPin;
    lotId?: string;
    canonicalUnits: number;
    quarantineLocationId?: string;
    disposition?: 'RESTOCK' | 'QUARANTINE';
    reason: string;
    integrityDecision: string;
    idempotencyKey: string;
  },
  group?: ReturnGroup
) {
  // Serialize the operation key across lines, then quantity checks for this sold line.
  await db.$queryRaw(
    Prisma.sql`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${scope.organizationId + ':return:' + input.idempotencyKey}, 0))`
  );
  await db.$queryRaw(Prisma.sql`SELECT id FROM pharmacy_sale_lines WHERE id=${input.saleLineId}
    AND "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} FOR UPDATE`);
  const line = await db.pharmacySaleLine.findFirst({
    where: { id: input.saleLineId, organizationId: scope.organizationId, branchId: scope.branchId },
    include: {
      sale: {
        include: {
          customerOrder: { select: { status: true, shopOrder: { select: { id: true } } } },
        },
      },
      medicine: true,
      allocations: { orderBy: { id: 'asc' } },
      returnLines: true,
      unidentifiedReturnHolds: true,
    },
  });
  if (!line || line.sale.status !== 'COMPLETED') throw new PharmacySaleError('NOT_FOUND');
  // Before handover the order must own a physical return. A normal counter
  // return here would let an outstanding order complete with its goods already back.
  const linked = line.sale.customerOrder;
  if (linked?.shopOrder && linked.status !== 'COMPLETED' && !group?.returningOrder)
    throw new PharmacySaleError('LINE_ON_ORDER_BILL');
  // A controlled classification added after group preflight requires a fresh inspection.
  if (group && line.medicine.controlled && !group.witness)
    throw new PharmacySaleError('INVALID_STATE');
  const witness = line.medicine.controlled
    ? (group?.witness ??
      (await controlledSaleRestorationWitness(db, scope, input.controlledWitness)))
    : undefined;
  const requestedDisposition = input.disposition ?? 'QUARANTINE';
  const disposition = input.lotId ? requestedDisposition : 'QUARANTINE';
  // Keep legacy request fingerprints stable; never infer physical identity from allocations.
  // Credentials are transient and never become event payloads or replay fingerprints.
  const { controlledWitness: _pin, ...fingerprintInput } = input;
  void _pin;
  const fingerprint = JSON.stringify({ ...fingerprintInput, disposition: requestedDisposition });
  const prior = await db.pharmacySaleEvent.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      saleId: line.saleId,
      kind: 'RETURNED',
      payload: { path: ['idempotencyKey'], equals: input.idempotencyKey },
    },
  });
  if (prior) {
    const payload = prior.payload as { fingerprint?: string; returnId?: string };
    if (payload.fingerprint !== fingerprint) throw new PharmacySaleError('IDEMPOTENCY_CONFLICT');
    const saleReturn = await db.pharmacySaleReturn.findFirst({
      where: {
        id: payload.returnId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        originalSaleId: line.saleId,
      },
      include: {
        lines: { orderBy: { id: 'asc' } },
        unidentifiedHolds: { include: { verificationTask: true } },
      },
    });
    const hold = saleReturn?.unidentifiedHolds[0];
    if (saleReturn && hold)
      return {
        saleReturn,
        returnLine: null,
        movement: null,
        holding: hold,
        verificationTask: hold.verificationTask,
        returnId: saleReturn.id,
        replayed: true,
      };
    const returnLine = saleReturn?.lines[0];
    const movement =
      returnLine &&
      (await db.pharmacyStockMovement.findFirst({
        where: {
          id: returnLine.stockMovementId,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
        },
      }));
    if (!saleReturn || !returnLine || !movement) throw new PharmacySaleError('INVALID_STATE');
    return { saleReturn, returnLine, movement, returnId: saleReturn.id, replayed: true };
  }
  const returned =
    line.returnLines.reduce((sum, item) => sum + item.canonicalUnits, 0) +
    line.unidentifiedReturnHolds.reduce((sum, item) => sum + item.canonicalUnits, 0);
  if (
    !Number.isSafeInteger(input.canonicalUnits) ||
    input.canonicalUnits <= 0 ||
    returned + input.canonicalUnits > line.canonicalUnits
  )
    throw new PharmacySaleError('RETURN_EXCEEDS_SOLD');
  if (!input.reason.trim() || !input.integrityDecision.trim())
    throw new PharmacySaleError('INVALID_STATE');
  const allocations = line.allocations.filter((row) => row.inventoryLotId === input.lotId);
  if (input.lotId && !allocations.length) throw new PharmacySaleError('CROSS_BRANCH_REFERENCE');
  if (
    input.lotId &&
    input.canonicalUnits >
      allocations.reduce((sum, row) => sum + row.canonicalUnits, 0) -
        line.returnLines
          .filter((row) => row.inventoryLotId === input.lotId)
          .reduce((sum, row) => sum + row.canonicalUnits, 0)
  )
    throw new PharmacySaleError('RETURN_EXCEEDS_SOLD');
  let quarantineLocationId = input.quarantineLocationId;
  if (disposition === 'QUARANTINE') {
    const location =
      (quarantineLocationId || !input.lotId) &&
      (await db.pharmacyStockLocation.findFirst({
        where: {
          id: quarantineLocationId,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          active: true,
          kind: 'QUARANTINE',
        },
        orderBy: { id: 'asc' },
      }));
    if (!location) throw new PharmacySaleError('CROSS_BRANCH_REFERENCE');
    quarantineLocationId = location.id;
  }
  const saleReturn =
    group?.header ??
    (await db.pharmacySaleReturn.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        originalSaleId: line.saleId,
        actorId: scope.actorId,
        reason: input.reason,
      },
    }));
  if (!input.lotId) {
    const money = priceReturn(line, input.canonicalUnits);
    const holding = await db.pharmacyUnidentifiedReturnHold.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        returnId: saleReturn.id,
        saleLineId: line.id,
        quarantineLocationId: quarantineLocationId!,
        canonicalUnits: input.canonicalUnits,
        ...money,
        integrityDecision: input.integrityDecision,
        actorId: scope.actorId,
      },
    });
    const verificationTask = await db.pharmacyReturnVerificationTask.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        holdingId: holding.id,
        requestedByUserId: scope.actorId,
      },
    });
    await postUnidentifiedSaleReturnEntry(db, scope, {
      holdingId: holding.id,
      at: saleReturn.createdAt,
    });
    await event(db, scope, line.saleId, 'RETURNED', input.reason, {
      returnId: saleReturn.id,
      disposition,
      holdingId: holding.id,
      verificationTaskId: verificationTask.id,
      integrityDecision: input.integrityDecision,
      idempotencyKey: input.idempotencyKey,
      fingerprint,
    });
    return {
      saleReturn,
      returnLine: null,
      movement: null,
      holding,
      verificationTask,
      returnId: saleReturn.id,
      replayed: false,
    };
  }
  let firstReturnLine: Awaited<ReturnType<typeof db.pharmacySaleReturnLine.create>> | undefined;
  let firstMovement: Awaited<ReturnType<typeof db.pharmacyStockMovement.create>> | undefined;
  const restorations: Array<{
    sourceMovementId: string;
    restorationMovementId: string;
    quantityCanonicalUnits: number;
    restoreSellable: boolean;
  }> = [];
  // DEV-501: the same pure plan prices the counter's refund quote.
  const plan = planLotReturn(line, input.lotId, input.canonicalUnits);
  // DEV-825: every lock this return takes, before its first write and in the
  // global order (stock-lock-order.ts): the register when it writes one, then the
  // batch (a restock shares the recall boundary; never restore unsafe stock as
  // available), then every slice's balance in key order. Slices follow the
  // allocation's FEFO order, which is not the key order when one lot was sold
  // from two locations.
  if (witness) await lockRegister(db, scope.organizationId, scope.branchId);
  if (disposition === 'RESTOCK' && plan.slices.length)
    await lockStockRowsFrom(
      db,
      scope.organizationId,
      Prisma.sql`SELECT l."manufacturingBatchId" AS "batchId" FROM pharmacy_inventory_lots l
        WHERE l."organizationId"=${scope.organizationId}
          AND l.id IN (${Prisma.join(plan.slices.map(({ allocation }) => allocation.inventoryLotId))})`,
      { batch: 'update' }
    );
  await lockStockBalances(
    db,
    scope,
    plan.slices.map(({ allocation }) =>
      disposition === 'RESTOCK'
        ? {
            inventoryLotId: allocation.inventoryLotId,
            stockLocationId: allocation.stockLocationId,
            disposition: 'AVAILABLE',
          }
        : {
            inventoryLotId: allocation.inventoryLotId,
            stockLocationId: quarantineLocationId!,
            disposition: 'QUARANTINE',
          }
    )
  );
  for (const { allocation, units, money } of plan.slices) {
    let sealedPacksBack = 0;
    let sealedUnitsPerPack = 1;
    if (disposition === 'RESTOCK') {
      const lot = await db.pharmacyInventoryLot.findFirst({
        where: {
          id: allocation.inventoryLotId,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
        },
        include: { batch: true },
      });
      const location = await db.pharmacyStockLocation.findFirst({
        where: {
          id: allocation.stockLocationId,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          active: true,
          kind: { notIn: ['QUARANTINE', 'RETURNS'] },
        },
      });
      if (
        !lot ||
        lot.batch.state !== 'ACTIVE' ||
        hasKnownExpiryPassed(lot.batch.expiresAt, new Date()) ||
        !location
      )
        throw new PharmacySaleError('UNSAFE_STOCK');
      // T3g: a lot the line could draw only whole sealed packs from (`saleLineLotFits`, e.g. a
      // lot received at a different pack size) takes its returned whole packs back as sealed
      // packs, so that lot can sell them again. A part pack stays loose, as before.
      const fit = (
        await saleLineLotFitsFor(
          db,
          scope,
          {
            packLevelId: line.packLevelId,
            canonicalUnitsPerSaleUnit: line.canonicalUnitsPerSaleUnit,
            saleUnit: line.saleUnit,
          },
          [
            {
              inventoryLotId: lot.id,
              packLevelId: lot.packLevelId,
              unitsPerPack: lot.unitsPerPack,
            },
          ],
          new Date()
        )
      ).get(lot.id);
      if (fit?.fit === 'WHOLE_PACKS') sealedPacksBack = Math.floor(units / lot.unitsPerPack);
      sealedUnitsPerPack = lot.unitsPerPack;
    }
    const stockLocationId =
      disposition === 'RESTOCK' ? allocation.stockLocationId : quarantineLocationId!;
    const movement = await db.pharmacyStockMovement.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        inventoryLotId: allocation.inventoryLotId,
        stockLocationId,
        kind: 'RETURN',
        disposition: disposition === 'RESTOCK' ? 'AVAILABLE' : 'QUARANTINE',
        quantityUnits: units,
        sealedPackDelta: sealedPacksBack,
        looseUnitDelta: units - sealedPacksBack * sealedUnitsPerPack,
        actorId: scope.actorId,
        reason: input.reason,
        idempotencyKey: `${input.idempotencyKey}:${allocation.id}`,
      },
    });
    // DEV-1052: a return set aside for inspection is an inventory hold, placed by this person.
    if (disposition === 'QUARANTINE')
      await recordQuarantineHold(db, scope, {
        inventoryLotId: allocation.inventoryLotId,
        stockLocationId,
        units,
        authority: 'INVENTORY',
        origin: 'CUSTOMER_RETURN',
        movementId: movement.id,
        reason: input.reason,
      });
    const returnedLine = await db.pharmacySaleReturnLine.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        returnId: saleReturn.id,
        saleLineId: line.id,
        inventoryLotId: allocation.inventoryLotId,
        stockLocationId,
        canonicalUnits: units,
        ...money,
        integrityDecision: `${disposition}: ${input.integrityDecision}`,
        stockMovementId: movement.id,
      },
    });
    line.returnLines.push(returnedLine);
    await postSaleReturnEntry(db, scope, {
      saleReturnLineId: returnedLine.id,
      at: saleReturn.createdAt,
    });
    firstReturnLine ??= returnedLine;
    firstMovement ??= movement;
    if (allocation.stockMovementId) {
      restorations.push({
        sourceMovementId: allocation.stockMovementId,
        restorationMovementId: movement.id,
        quantityCanonicalUnits: units,
        restoreSellable: disposition === 'RESTOCK',
      });
    }
  }
  await appendControlledRestorations(db, {
    organizationId: scope.organizationId,
    branchId: scope.branchId,
    recordedByUserId: scope.actorId,
    witness,
    reason: disposition === 'RESTOCK' ? 'Returned to stock' : 'Returned to quarantine',
    lines: restorations,
  });
  if (plan.remaining || !firstReturnLine || !firstMovement)
    throw new PharmacySaleError('INVALID_QUANTITY');
  // DEV-92: a serialized pack returned whole to sellable stock may be sold again.
  if (
    disposition === 'RESTOCK' &&
    line.returnLines.reduce((total, returned) => total + returned.canonicalUnits, 0) >=
      line.canonicalUnits
  ) {
    await releaseSoldPackSerials(db, scope, line.saleId, new Date(), line.id);
  }
  await event(db, scope, line.saleId, 'RETURNED', input.reason, {
    returnId: saleReturn.id,
    disposition,
    lotId: input.lotId,
    integrityDecision: input.integrityDecision,
    idempotencyKey: input.idempotencyKey,
    fingerprint,
  });
  return {
    saleReturn,
    returnLine: firstReturnLine,
    movement: firstMovement,
    returnId: saleReturn.id,
    replayed: false,
  };
}

/**
 * DEV-501: the money value snapshotted for one recorded sale return, so the counter can
 * refund exactly what that return is worth in the same transaction. A replayed return
 * reads the same snapshot, so its refund amount (and refund idempotency hash) is stable.
 */
/** The selected receipt lines share one return header, manager authorization and witnessed inspection. */
export async function returnSaleLines(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    saleId: string;
    requestId: string;
    reason: string;
    controlledWitness?: ControlledRestorationPin;
    lines: {
      saleLineId: string;
      canonicalUnits: number;
      lotId?: string;
      disposition: 'RESTOCK' | 'QUARANTINE';
      quarantineLocationId?: string;
      integrityDecision: string;
    }[];
    refund?: {
      originalTenderId: string;
      deviceId: string;
      businessDate: Date;
      amountMinor?: number;
      manualCashFallback: boolean;
    };
  }
) {
  const ids = input.lines.map((l) => l.saleLineId);
  if (ids.length < 2 || ids.length > 100 || new Set(ids).size !== ids.length)
    throw new PharmacySaleError('INVALID_QUANTITY');
  const [receipt] = await db.$queryRaw<
    { id: string }[]
  >`SELECT id FROM pharmacy_sales WHERE id=${input.saleId} AND "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} AND status='COMPLETED' FOR UPDATE`;
  if (!receipt) throw new PharmacySaleError('NOT_FOUND');
  const where = {
    organizationId: scope.organizationId,
    branchId: scope.branchId,
    saleId: input.saleId,
  };
  const sold = await db.pharmacySaleLine.findMany({
    where: { ...where, id: { in: ids } },
    select: { id: true, medicine: { select: { controlled: true } } },
  });
  if (sold.length !== ids.length) throw new PharmacySaleError('CROSS_BRANCH_REFERENCE');
  const witness = sold.some((l) => l.medicine.controlled)
    ? await controlledSaleRestorationWitness(db, scope, input.controlledWitness)
    : undefined;
  const id =
    'multi_' +
    createHash('sha256')
      .update(canonicalJson([scope.organizationId, scope.branchId, input.requestId]))
      .digest('hex');
  const lines = [...input.lines].sort((a, b) => a.saleLineId.localeCompare(b.saleLineId));
  const fingerprint = createHash('sha256')
    .update(
      canonicalJson({
        saleId: input.saleId,
        actorId: scope.actorId,
        reason: input.reason,
        lines,
        refund: input.refund
          ? { ...input.refund, businessDate: input.refund.businessDate.toISOString() }
          : null,
      })
    )
    .digest('hex');
  const prior = await db.pharmacySaleEvent.findFirst({
    where: { id, ...where, kind: 'RETURNED' },
    select: { payload: true },
  });
  if (prior) {
    if ((prior.payload as { fingerprint?: string })?.fingerprint !== fingerprint)
      throw new PharmacySaleError('IDEMPOTENCY_CONFLICT');
    return { returnId: id, returnedMinor: await saleReturnValueMinor(db, scope, id) };
  }
  const header = await db.pharmacySaleReturn.create({
    data: {
      id,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      originalSaleId: input.saleId,
      actorId: scope.actorId,
      reason: input.reason,
    },
  });
  for (const line of lines) {
    const returned = await returnSaleLine(
      db,
      scope,
      { ...line, reason: input.reason, idempotencyKey: id + ':' + line.saleLineId },
      { [returnGroup]: true, header, witness }
    );
    if (returned.replayed) throw new PharmacySaleError('IDEMPOTENCY_CONFLICT');
  }
  await db.pharmacySaleEvent.create({
    data: {
      ...where,
      id,
      kind: 'RETURNED',
      actorId: scope.actorId,
      reason: input.reason,
      payload: { returnId: id, fingerprint, saleLineIds: ids },
    },
  });
  return { returnId: id, returnedMinor: await saleReturnValueMinor(db, scope, id) };
}

export async function saleReturnValueMinor(db: ScopedDb, scope: LedgerScope, returnId: string) {
  const where = { organizationId: scope.organizationId, branchId: scope.branchId, returnId };
  const select = { grossMinor: true, discountMinor: true } as const;
  const [lines, holds] = await Promise.all([
    db.pharmacySaleReturnLine.findMany({ where, select }),
    db.pharmacyUnidentifiedReturnHold.findMany({ where, select }),
  ]);
  const rows = [...lines, ...holds];
  // A return always has rows; an unpriced (legacy) row cannot be valued for a refund.
  if (!rows.length || rows.some((row) => row.grossMinor == null || row.discountMinor == null))
    throw new PharmacySaleError('INVALID_STATE');
  return rows.reduce((sum, row) => sum + row.grossMinor! - row.discountMinor!, 0);
}

export async function captureDemand(
  db: ScopedDb,
  scope: LedgerScope,
  {
    shareBillDemand,
    ...input
  }: {
    shareBillDemand?: boolean;
    saleId?: string;
    requestedMedicineId?: string;
    requestedText?: string;
    strength?: string;
    form?: string;
    presentation?: string;
    saleUnit: 'PACK' | 'STRIP' | 'UNIT';
    quantity: number;
    reason: Parameters<typeof db.unfulfilledDemandEvent.create>[0]['data']['reason'];
    inventoryRuleSnapshot: unknown;
    estimatedValueMinor?: number;
    estimatedMarginMinor?: number;
    customerId?: string;
    consentRecorded?: boolean;
    /** DEV-81: the counter device; lines from one terminal group into a visit. */
    terminalId?: string;
    /** DEV-81: the full quantity asked for; `quantity` stays the unmet part. */
    requestedQty?: number;
    outcome?: LostSaleOutcome;
    notifyOptIn?: boolean;
    notifyPhone?: string;
    freeText?: string;
    matchedProductId?: string;
    matchConfidence?: number;
  },
  now: Date = new Date(),
  eventId?: string
) {
  if (!input.requestedMedicineId && !input.requestedText?.trim())
    throw new PharmacySaleError('INVALID_QUANTITY');
  if (input.customerId && !input.consentRecorded) throw new PharmacySaleError('CONSENT_REQUIRED');
  if (input.requestedQty !== undefined && input.requestedQty < input.quantity)
    throw new PharmacySaleError('INVALID_QUANTITY');
  let notify: ReturnType<typeof notifyCapture>;
  try {
    notify = notifyCapture(input);
  } catch {
    throw new PharmacySaleError('CONSENT_REQUIRED');
  }
  // Check the bill's branch for every linked event. The bill lock serializes shared captures.
  const [bill] = input.saleId
    ? await db.$queryRaw<
        { id: string }[]
      >`SELECT id FROM pharmacy_sales WHERE id=${input.saleId} AND "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} FOR UPDATE`
    : [];
  if (input.saleId && !bill) throw new PharmacySaleError('NOT_FOUND');
  if (shareBillDemand && bill) {
    // An old automatic search miss must never absorb a cashier's confirmed request.
    const snapshot = input.inventoryRuleSnapshot;
    const confirmedRequest =
      typeof snapshot === 'object' &&
      snapshot !== null &&
      'source' in snapshot &&
      (snapshot.source === 'COUNTER_NO_MATCH_CONFIRMED' || snapshot.source === 'CUSTOMER_REQUEST');
    const existing = await db.unfulfilledDemandEvent.findFirst({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        saleId: bill.id,
        status: 'OPEN',
        requestedMedicineId: input.requestedMedicineId ?? null,
        ...(!input.requestedMedicineId && {
          requestedText: { equals: input.requestedText!.trim(), mode: 'insensitive' as const },
          ...(confirmedRequest && { NOT: UNCONFIRMED_COUNTER_MISS }),
        }),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (existing) {
      if (existing.saleUnit !== input.saleUnit) throw new PharmacySaleError('IDEMPOTENCY_CONFLICT');
      return existing;
    }
  }
  const outcome = input.outcome ?? 'UNKNOWN';
  // DEV-81: visit, price and loss are derived here, never taken from the client.
  const { visitId, visitType } = await resolveVisit(db, scope, {
    terminalId: input.terminalId,
    customerId: input.customerId,
    saleId: input.saleId,
    now,
    newId: randomUUID,
  });
  const unitPricePkrMinor = await serverUnitPriceMinor(
    db,
    scope,
    input.requestedMedicineId,
    input.saleUnit
  );
  const unknown =
    outcome === 'UNKNOWN' && visitType !== 'WALK_OUT'
      ? (await branchUnknownLossProbability(db, scope, now)).probability
      : 0;
  const probability = lossProbability({
    outcome,
    visitType,
    createdAt: now,
    now,
    unknownProbability: unknown,
  });
  return db.unfulfilledDemandEvent.create({
    data: {
      ...input,
      ...notify,
      id: eventId,
      outcome,
      freeText: input.freeText?.trim() || null,
      requestedQty: input.requestedQty ?? input.quantity,
      visitId,
      visitType,
      unitPricePkrMinor,
      lossProbability: probability,
      estLossPkrMinor: estimateLossMinor({
        quantity: input.quantity,
        unitPriceMinor: unitPricePkrMinor,
        probability,
      }),
      inventoryRuleSnapshot: input.inventoryRuleSnapshot as Prisma.InputJsonValue,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      capturedByUserId: scope.actorId,
      createdAt: now,
    },
  });
}

/** Record the counter request and its optional restock follow-up in one tenant transaction. */
export async function recordCounterDemand(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    requestId: string;
    saleId?: string;
    requestedText: string;
    requestedMedicineId?: string;
    quantity: number;
    reason:
      'STOCKOUT' | 'NOT_CARRIED' | 'PACK_UNAVAILABLE' | 'PRICE_REJECTED' | 'SUBSTITUTE_DECLINED';
    followUp?: { customerId: string; channel: 'SMS' | 'WHATSAPP'; reserveOnArrival: boolean };
  }
) {
  if (
    !Number.isSafeInteger(input.quantity) ||
    input.quantity < 1 ||
    input.quantity > MAX_COUNTER_DEMAND_QUANTITY
  )
    throw new PharmacySaleError('INVALID_QUANTITY');
  const { requestId, ...request } = input;
  const digest = (value: unknown) =>
    createHash('sha256').update(canonicalJson(value)).digest('hex');
  const id = 'asked_' + digest([scope.organizationId, scope.branchId, scope.actorId, requestId]);
  const fingerprint = digest(request);
  await db.$queryRaw(Prisma.sql`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${id}, 0))`);
  const existing = await db.unfulfilledDemandEvent.findFirst({
    where: { id, organizationId: scope.organizationId, branchId: scope.branchId },
    select: { inventoryRuleSnapshot: true },
  });
  if (existing) {
    if ((existing.inventoryRuleSnapshot as { fingerprint?: string })?.fingerprint !== fingerprint)
      throw new PharmacySaleError('IDEMPOTENCY_CONFLICT');
    return { id };
  }
  const medicine =
    input.requestedMedicineId &&
    (await db.medicine.findFirst({
      where: { id: input.requestedMedicineId, organizationId: scope.organizationId },
      select: { id: true },
    }));
  if (input.requestedMedicineId && !medicine) throw new PharmacySaleError('NOT_FOUND');
  if (input.followUp && !medicine) throw new PharmacySaleError('INVALID_STATE');
  const demand = await captureDemand(
    db,
    scope,
    {
      shareBillDemand: true,
      saleId: input.saleId,
      requestedText: input.requestedText,
      requestedMedicineId: input.requestedMedicineId,
      saleUnit: 'UNIT',
      quantity: input.quantity,
      reason: input.reason,
      inventoryRuleSnapshot: { source: 'CUSTOMER_REQUEST', fingerprint },
    },
    new Date(),
    id
  );
  if (input.followUp) {
    const { customerId, channel, reserveOnArrival } = input.followUp;
    const customer = await db.pharmacyCustomer.findFirst({
      where: { id: customerId, organizationId: scope.organizationId, active: true },
      select: { patientId: true },
    });
    if (!customer) throw new PharmacySaleError('NOT_FOUND');
    await activateRestockBranch(db, scope);
    const prior = await db.pharmacyRestockInterest.findFirst({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        demandEventId: demand.id,
        patientId: customer.patientId,
      },
    });
    if (prior) {
      if (prior.channel !== channel || prior.reserveOnArrival !== reserveOnArrival)
        throw new PharmacySaleError('IDEMPOTENCY_CONFLICT');
      return { id: demand.id };
    }
    await addRestockInterest(db, scope, {
      demandEventId: demand.id,
      quantityUnits: input.quantity,
      patientId: customer.patientId,
      channel,
      reserveOnArrival,
    });
  }
  return { id: demand.id };
}

export async function recoverDemandWithAlternate(
  db: ScopedDb,
  scope: LedgerScope,
  demandId: string,
  saleLineId: string
) {
  const demand = await db.unfulfilledDemandEvent.findFirst({
    where: {
      id: demandId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'OPEN',
    },
  });
  const line = await db.pharmacySaleLine.findFirst({
    where: { id: saleLineId, organizationId: scope.organizationId, branchId: scope.branchId },
  });
  if (!demand || !line || !demand.saleId || demand.saleId !== line.saleId)
    throw new PharmacySaleError('CROSS_BRANCH_REFERENCE');
  return db.unfulfilledDemandEvent.update({
    where: { organizationId_id: { organizationId: scope.organizationId, id: demandId } },
    data: { status: 'RECOVERED', recoveredSaleLineId: saleLineId, recoveredAt: new Date() },
  });
}

export async function demandAggregate(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  from: Date,
  to: Date
) {
  const rows = await db.unfulfilledDemandEvent.groupBy({
    by: ['requestedMedicineId', 'requestedText', 'reason'],
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      createdAt: { gte: from, lt: to },
    },
    _count: { _all: true },
    _sum: { quantity: true, estimatedValueMinor: true, estimatedMarginMinor: true },
    orderBy: [
      { _count: { id: 'desc' } },
      { requestedMedicineId: 'asc' },
      { requestedText: 'asc' },
      { reason: 'asc' },
    ],
  });
  const medicineIds = [...new Set(rows.flatMap((row) => row.requestedMedicineId ?? []))];
  const medicines = medicineIds.length
    ? await db.medicine.findMany({
        where: { organizationId: scope.organizationId, id: { in: medicineIds } },
        select: { id: true, productName: true },
      })
    : [];
  const names = new Map(medicines.map((medicine) => [medicine.id, medicine.productName]));
  return {
    label: 'Estimate',
    method: 'Recorded demand events grouped by item and reason.',
    window: { from, to },
    exclusions: ['searches without a recorded event', 'abandoned carts'],
    confidence:
      'Older searches with no match may have been recorded automatically and can make demand look higher. Missed requests can make it look lower.',
    rows: rows.map((row) => ({
      ...row,
      medicineName: row.requestedMedicineId ? (names.get(row.requestedMedicineId) ?? null) : null,
    })),
  };
}

/** Campaign-key prefixes owned by server lifecycles (refill cycles, customer orders). */
export const RESERVED_RESTOCK_CAMPAIGN_PREFIXES = ['refill-cycle:', 'order:'] as const;

export function isReservedRestockCampaignKey(campaignKey: string | null | undefined) {
  const key = campaignKey?.trim().toLowerCase();
  return Boolean(
    key && RESERVED_RESTOCK_CAMPAIGN_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

export async function addRestockInterest(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    demandEventId: string;
    patientId?: string;
    channel?: 'SMS' | 'WHATSAPP';
    reserveOnArrival?: boolean;
    quantityUnits: number;
    campaignKey?: string;
  }
) {
  if (!Number.isSafeInteger(input.quantityUnits) || input.quantityUnits <= 0)
    throw new PharmacySaleError('INVALID_QUANTITY');
  // DEV-845: refill-cycle and order holds are settled only by their own lifecycle;
  // a counter interest may not borrow their keys.
  if (isReservedRestockCampaignKey(input.campaignKey)) throw new PharmacySaleError('INVALID_STATE');
  const demand = await db.unfulfilledDemandEvent.findFirst({
    where: {
      id: input.demandEventId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'OPEN',
    },
  });
  if (!demand) throw new PharmacySaleError('NOT_FOUND');
  if ((input.patientId === undefined) !== (input.channel === undefined))
    throw new PharmacySaleError('CONSENT_REQUIRED');

  if (input.patientId && input.channel) {
    const consent = await db.patientConsent.findFirst({
      where: {
        organizationId: scope.organizationId,
        patientId: input.patientId,
        purpose: 'REMINDERS',
        channel: input.channel,
      },
      orderBy: { version: 'desc' },
    });
    if (!consent?.granted || consent.revokedAt) throw new PharmacySaleError('CONSENT_REQUIRED');
  }

  return db.pharmacyRestockInterest.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      demandEventId: demand.id,
      patientId: input.patientId,
      channel: input.channel,
      reserveOnArrival: input.reserveOnArrival ?? false,
      quantityUnits: input.quantityUnits,
      campaignKey: input.campaignKey,
      createdByUserId: scope.actorId,
    },
  });
}

/** DEM-03 restock tables enforce exactly one branch through FORCE RLS. */
async function activateRestockBranch(db: ScopedDb, scope: Pick<LedgerScope, 'branchId'>) {
  await db.$queryRaw(
    Prisma.sql`SELECT set_config('app.current_branch_id', ${scope.branchId}, true)`
  );
}

export async function captureSafeRestockArrival(
  db: ScopedDb,
  scope: LedgerScope,
  input: { inventoryLotId: string; at?: Date; policy?: BackInStockPolicy }
) {
  const at = input.at ?? new Date();
  const policy = input.policy ?? readBackInStockPolicy();
  const lot = await db.pharmacyInventoryLot.findFirst({
    where: {
      id: input.inventoryLotId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
    include: {
      batch: { select: { medicineId: true, state: true, expiresAt: true } },
      balances: {
        where: { disposition: 'AVAILABLE', onHandUnits: { gt: 0 } },
        orderBy: { stockLocationId: 'asc' },
      },
    },
  });
  if (
    !lot?.receivedAt ||
    lot.batch.state !== 'ACTIVE' ||
    hasKnownExpiryPassed(lot.batch.expiresAt, at) ||
    lot.balances.length === 0
  )
    throw new PharmacySaleError('UNSAFE_STOCK');

  await activateRestockBranch(db, scope);
  const interests = await db.pharmacyRestockInterest.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'OPEN',
      // DEV-79: a waiting request expires; it is never notified after the window.
      createdAt: { gt: restockRequestCutoff(at, policy) },
      demandEvent: { requestedMedicineId: lot.batch.medicineId, status: 'OPEN' },
    },
    include: { patient: { select: { phone: true } } },
    // DEV-79: first-in, first-out; the id breaks ties so every run orders alike.
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const captured = [];
  for (const interest of backInStockQueue(interests, at, policy).queue) {
    let reservation = null;
    if (interest.reserveOnArrival) {
      reservation = await db.pharmacyRestockReservation.create({
        data: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          interestId: interest.id,
          inventoryLotId: lot.id,
          stockLocationId: lot.balances[0]!.stockLocationId,
          reservedUnits: interest.quantityUnits,
        },
      });
    }
    if (!interest.patientId || !interest.channel) {
      captured.push({ interestId: interest.id, reservation, notification: null });
      continue;
    }
    const consent = await db.patientConsent.findFirst({
      where: {
        organizationId: scope.organizationId,
        patientId: interest.patientId,
        purpose: 'REMINDERS',
        channel: interest.channel,
      },
      orderBy: { version: 'desc' },
    });
    // A withdrawn consent or missing number skips this customer only: the
    // request stays OPEN and unnotified, and the rest of the queue is served.
    if (!consent?.granted || consent.revokedAt || !interest.patient?.phone) {
      captured.push({ interestId: interest.id, reservation, notification: null });
      continue;
    }
    const notification = await db.pharmacyRestockNotification.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        interestId: interest.id,
        channel: interest.channel,
        destination: interest.patient.phone,
        consentId: consent.id,
        inventoryLotId: lot.id,
        idempotencyKey: `restock:${interest.id}:${lot.id}`,
      },
      // DEV-845: `destination` is the customer's phone; the sender reads it on the server.
      select: { id: true, status: true },
    });
    await db.pharmacyRestockInterest.update({
      where: { organizationId_id: { organizationId: scope.organizationId, id: interest.id } },
      data: { status: 'NOTIFIED' },
    });
    captured.push({
      interestId: interest.id,
      reservation,
      notification: { id: notification.id, status: notification.status, hasContact: true },
    });
  }
  return captured;
}

export async function optOutRestockInterest(db: ScopedDb, scope: LedgerScope, interestId: string) {
  const interest = await db.pharmacyRestockInterest.findFirst({
    where: { id: interestId, organizationId: scope.organizationId, branchId: scope.branchId },
  });
  if (!interest || interest.status === 'RECOVERED') throw new PharmacySaleError('NOT_FOUND');
  // Order and refill-subscription holds are settled only by their own lifecycle.
  if (interest.orderLineId || isRefillCycleCampaignKey(interest.campaignKey))
    throw new PharmacySaleError('INVALID_STATE');
  const at = new Date();
  await db.pharmacyRestockNotification.updateMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      interestId,
      status: 'CAPTURED',
    },
    data: { status: 'CANCELLED', cancelledAt: at },
  });
  await db.pharmacyRestockReservation.updateMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      interestId,
      status: 'RESERVED',
    },
    data: { status: 'RELEASED', settledAt: at },
  });
  return db.pharmacyRestockInterest.update({
    where: { organizationId_id: { organizationId: scope.organizationId, id: interestId } },
    data: { status: 'OPTED_OUT' },
  });
}

export async function recoverRestockInterest(
  db: ScopedDb,
  scope: LedgerScope,
  input: { interestId: string; saleLineId: string }
) {
  const interest = await db.pharmacyRestockInterest.findFirst({
    where: {
      id: input.interestId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: { in: ['OPEN', 'NOTIFIED'] },
    },
    include: {
      demandEvent: true,
      notifications: { where: { status: 'CAPTURED' }, select: { id: true } },
    },
  });
  if (interest?.orderLineId || isRefillCycleCampaignKey(interest?.campaignKey))
    throw new PharmacySaleError('INVALID_STATE');
  const line = await db.pharmacySaleLine.findFirst({
    where: { id: input.saleLineId, organizationId: scope.organizationId, branchId: scope.branchId },
    include: { sale: true },
  });
  if (
    !interest ||
    !line ||
    line.medicineId !== interest.demandEvent.requestedMedicineId ||
    line.sale.status !== 'COMPLETED' ||
    line.sale.receiptNumber === null
  )
    throw new PharmacySaleError('CROSS_BRANCH_REFERENCE');
  // Recovery credit starts only when the back-in-stock notice was actually
  // sent (provider accepted it); a sale completed before that is not credited.
  // The log's updatedAt is the PENDING->SENT write; createdAt is only the claim.
  const noticeKeys = interest.notifications.map((notice) => `back-in-stock:${notice.id}`);
  const sentLogs = noticeKeys.length
    ? await db.pharmacyMessageLog.findMany({
        where: {
          organizationId: scope.organizationId,
          kind: 'BACK_IN_STOCK',
          status: 'SENT',
          dedupeKey: { in: noticeKeys },
        },
        select: { updatedAt: true },
      })
    : [];
  const firstSentAt = sentLogs.map((log) => log.updatedAt.getTime()).sort((x, y) => x - y)[0];
  const soldAt = line.sale.completedAt;
  if (firstSentAt === undefined || !soldAt || soldAt.getTime() <= firstSentAt)
    throw new PharmacySaleError('INVALID_STATE');
  const recoveredAt = new Date();
  await db.unfulfilledDemandEvent.update({
    where: {
      organizationId_id: { organizationId: scope.organizationId, id: interest.demandEventId },
    },
    data: { status: 'RECOVERED', recoveredSaleLineId: line.id, recoveredAt },
  });
  await db.pharmacyRestockReservation.updateMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      interestId: interest.id,
      status: 'RESERVED',
    },
    data: { status: 'CONSUMED', settledAt: recoveredAt },
  });
  return db.pharmacyRestockInterest.update({
    where: { organizationId_id: { organizationId: scope.organizationId, id: interest.id } },
    data: {
      status: 'RECOVERED',
      recoveredSaleId: line.saleId,
      recoveredSaleLineId: line.id,
      recoveredAt,
    },
    include: {
      recoveredSale: { select: { receiptNumber: true, receiptDeviceId: true, businessDate: true } },
    },
  });
}

/** How far back notified requests are re-examined for a recovering sale. */
const RECOVERY_LOOKBACK_DAYS = 90;

/**
 * DEV-79: links notified back-in-stock requests to the completed sale that
 * recovered them, through the same attribution as `recoverRestockInterest`
 * (`recoveredSaleId` / `recoveredSaleLineId`). A request is recovered by a
 * receipted sale of the requested SKU at the branch completed after its notice
 * was sent and within the policy's recovery window, preferring the customer
 * who asked.
 * Each sale line recovers at most one request. Safe to run repeatedly.
 */
export async function linkRestockRecoveries(
  db: ScopedDb,
  scope: LedgerScope,
  input: { now?: Date; policy?: BackInStockPolicy } = {}
) {
  const now = input.now ?? new Date();
  const policy = input.policy ?? readBackInStockPolicy();
  await activateRestockBranch(db, scope);
  const interests = await db.pharmacyRestockInterest.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'NOTIFIED',
      orderLineId: null,
      demandEvent: { requestedMedicineId: { not: null } },
    },
    select: {
      id: true,
      patientId: true,
      demandEvent: { select: { requestedMedicineId: true } },
      notifications: {
        where: {
          status: 'CAPTURED',
          queuedAt: { gt: new Date(now.getTime() - RECOVERY_LOOKBACK_DAYS * DAY_MS) },
        },
        select: { id: true },
      },
    },
  });
  // A queued notice is not a delivered one. The window opens only when the
  // provider accepted the back-in-stock message, at the time it was sent;
  // withheld, failed or never-sent notices recover nothing.
  const noticeKeys = interests.flatMap((interest) =>
    interest.notifications.map((notice) => `back-in-stock:${notice.id}`)
  );
  const sent = noticeKeys.length
    ? await db.pharmacyMessageLog.findMany({
        where: {
          organizationId: scope.organizationId,
          kind: 'BACK_IN_STOCK',
          status: 'SENT',
          dedupeKey: { in: noticeKeys },
        },
        select: { dedupeKey: true, updatedAt: true },
      })
    : [];
  const sentAt = new Map(sent.map((log) => [log.dedupeKey, log.updatedAt]));
  const pending = interests
    .map((interest) => ({
      id: interest.id,
      patientId: interest.patientId,
      medicineId: interest.demandEvent.requestedMedicineId,
      notifiedAt: interest.notifications
        .map((notice) => sentAt.get(`back-in-stock:${notice.id}`))
        .filter((at): at is Date => at instanceof Date)
        .sort((a, b) => a.getTime() - b.getTime())[0],
    }))
    .filter(
      (interest): interest is typeof interest & { medicineId: string; notifiedAt: Date } =>
        !!interest.medicineId && !!interest.notifiedAt
    )
    .sort(
      (a, b) =>
        a.notifiedAt.getTime() - b.notifiedAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
  if (!pending.length) return [];

  const earliest = pending[0]!.notifiedAt;
  const latestClose = new Date(
    Math.max(...pending.map((interest) => interest.notifiedAt.getTime())) +
      policy.recoveryWindowDays * DAY_MS
  );
  const lines = await db.pharmacySaleLine.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      medicineId: { in: [...new Set(pending.map((interest) => interest.medicineId))] },
      sale: {
        status: 'COMPLETED',
        receiptNumber: { not: null },
        completedAt: { gt: earliest, lte: latestClose },
      },
    },
    select: {
      id: true,
      saleId: true,
      medicineId: true,
      sale: { select: { completedAt: true, customer: { select: { patientId: true } } } },
    },
  });
  const used = new Set(
    (
      await db.pharmacyRestockInterest.findMany({
        where: {
          organizationId: scope.organizationId,
          recoveredSaleLineId: { in: lines.map((line) => line.id) },
        },
        select: { recoveredSaleLineId: true },
      })
    ).map((row) => row.recoveredSaleLineId)
  );
  const candidates = lines
    .filter((line) => line.sale.completedAt && !used.has(line.id))
    .map((line) => ({
      saleLineId: line.id,
      saleId: line.saleId,
      medicineId: line.medicineId,
      patientId: line.sale.customer?.patientId ?? null,
      completedAt: line.sale.completedAt!,
    }));

  const linked = [];
  for (const interest of pending) {
    const line = selectRecoveryLine(
      interest,
      candidates.filter((candidate) => !used.has(candidate.saleLineId)),
      policy
    );
    if (!line) continue;
    used.add(line.saleLineId);
    const recovered = await recoverRestockInterest(db, scope, {
      interestId: interest.id,
      saleLineId: line.saleLineId,
    });
    linked.push({
      interestId: interest.id,
      saleId: line.saleId,
      saleLineId: line.saleLineId,
      recoveredAt: recovered.recoveredAt,
    });
  }
  return linked;
}

export async function restockRecoveryReport(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  campaignKey?: string
) {
  const rows = await db.pharmacyRestockInterest.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      ...(campaignKey ? { campaignKey } : {}),
    },
    select: {
      id: true,
      demandEventId: true,
      campaignKey: true,
      status: true,
      recoveredSaleLineId: true,
      recoveredAt: true,
      demandEvent: { select: { requestedMedicineId: true, requestedText: true, quantity: true } },
      recoveredSale: {
        select: { id: true, receiptNumber: true, receiptDeviceId: true, businessDate: true },
      },
    },
    orderBy: { createdAt: 'desc' },
  });
  // DEV-79: the counter finds a request by the reference its notice carried.
  return rows.map((row) => ({ ...row, reference: backInStockReference(row.id) }));
}
