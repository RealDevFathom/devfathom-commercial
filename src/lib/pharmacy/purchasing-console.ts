import { can, subjectFromSession } from '@/lib/abac';
import {
  actorCanApprovePurchase,
  procurementBranchIds,
  procurementGrantedForUser,
} from './procurement-access';
import { soloOwnerApprovalAllowed } from './purchase-approval';
/**
 * PH-PUR read models — PRD §6.3 PUR-01..PUR-06 as the purchasing consoles need
 * to show them.
 *
 * The PUR lane composed its writes and its refusals first; nothing in it reads
 * back a list, because a service that only ever posts does not need one. Every
 * function here is a projection over rows the write side already owns — no new
 * table, no derived state stored anywhere, and no decision the domain has not
 * already made.
 *
 * Two standing rules shape every query below:
 *
 * - **UX rule 16.** Every `where` carries an explicit `organizationId`. Forced
 *   RLS is the second wall; a picker that offered another tenant's supplier
 *   would be a security defect before it was a UX one.
 * - **UX rule 1.** A surface never asks for an identifier or a multiplier the
 *   application can resolve. Pack conversions, supplier eligibility and return
 *   windows are computed here so the operator picks a name and reads a number
 *   rather than typing either.
 */

import { z } from 'zod';
import { parseGs1DataMatrix, type Gs1Warning } from './gs1-datamatrix';
import { normalizeMedicineText } from './medicine';
import { packConversions, type PackLevelNode } from './pack-conversion';
import { untrackedEligibility } from './untracked-receipt';
import { packConversionLabel } from './pack-conversion-label';
import {
  assertSupplierEligible,
  PharmacyPurchasingError,
  supplierLicenceStatus,
  type SupplierCompliancePolicy,
  type SupplierLicenceEvidence,
  type SupplierLicenceStatus,
} from './purchasing';
import { readSupplierCompliancePolicy, supersededLicenceIds } from './supplier-compliance-policy';
import {
  eligibleHeldSupplierReturns,
  type HeldReturnAuthorization,
} from './warehouse-supplier-returns';
import { creditPosition, returnWindowDaysLeft } from './supplier-returns';
import { goodsReceiptMovementKeys } from './goods-receipt-keys';
export { receivedAgainstOrder } from './received-against-order';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

export type OrganizationScope = { organizationId: string };
export type BranchScope = OrganizationScope & { branchId: string };
type PurchasingOrderScope = OrganizationScope & { branchIds: string[]; includeUnscoped: boolean };

function orderBranchFilter(scope: PurchasingOrderScope) {
  return {
    OR: [
      { branchId: { in: scope.branchIds } },
      ...(scope.includeUnscoped ? [{ branchId: null }] : []),
    ],
  };
}

/**
 * PUR-01 — why a supplier may or may not be ordered from *right now*, in the
 * words the console prints. `assertSupplierEligible` owns the decision; this
 * only names it, so the badge and the refusal can never disagree.
 */
export type SupplierEligibility =
  | { orderable: true; reason: null }
  | { orderable: false; reason: 'NOT_AUTHORIZED' | 'NO_VALID_LICENCE' };

export type SupplierLicenceView = {
  id: string;
  licenceType: string;
  licenceNumber: string;
  issuingAuthority: string;
  issuedAt: Date;
  expiresAt: Date;
  evidenceUri: string | null;
  verified: boolean;
  /** Who filed it (PUR-01); null for filings made before the filer was recorded. */
  recordedByUserId: string | null;
  superseded: boolean;
  /** Negative once the licence has lapsed, so the console can say by how long. */
  daysToExpiry: number;
};

export type SupplierSummary = {
  id: string;
  name: string;
  legalName: string | null;
  authorized: boolean;
  active: boolean;
  serviceArea: string | null;
  contactName: string | null;
  contactPhone: string | null;
  paymentTermsDays: number;
  creditLimitMinor: number;
  eligibility: SupplierEligibility;
  /** The licence the eligibility decision rests on, or the latest filing if none qualifies. */
  governingLicence: SupplierLicenceView | null;
  licences: SupplierLicenceView[];
  /**
   * DEV-753: the policy status, kept apart from the evidence above. `checked: false`
   * means the owner has the supplier licence and trade-authorization checks off, so
   * `eligibility` is orderable without anything about this supplier being verified.
   * `licenceStatus` is what the licence evidence on file says either way.
   */
  compliance: { checked: boolean; policyVersion: number; licenceStatus: SupplierLicenceStatus };
};

const DAY_MS = 86_400_000;

export function daysBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / DAY_MS);
}

function eligibility(
  supplier: { authorized: boolean },
  licences: readonly SupplierLicenceEvidence[],
  at: Date,
  policy: SupplierCompliancePolicy
): SupplierEligibility {
  try {
    assertSupplierEligible({ authorized: supplier.authorized, licences, at, policy });
    return { orderable: true, reason: null };
  } catch (error) {
    if (error instanceof PharmacyPurchasingError) {
      return {
        orderable: false,
        reason: error.reason === 'SUPPLIER_NOT_AUTHORIZED' ? 'NOT_AUTHORIZED' : 'NO_VALID_LICENCE',
      };
    }
    throw error;
  }
}

type LicenceRow = {
  id: string;
  licenceType: string;
  licenceNumber: string;
  issuingAuthority: string;
  issuedAt: Date;
  expiresAt: Date;
  evidenceUri: string | null;
  verifiedAt: Date | null;
  recordedByUserId: string | null;
  supersedesId: string | null;
};

/**
 * Licence evidence is append-only, so a correction arrives as a *new* row
 * naming the one it replaces. A filing that something else supersedes is still
 * displayed — the audit trail is the point — but it is marked, because a
 * superseded licence is paperwork rather than permission.
 */
function licenceViews(rows: readonly LicenceRow[], at: Date): SupplierLicenceView[] {
  const superseded = new Set(rows.map((row) => row.supersedesId).filter(Boolean) as string[]);
  return rows
    .map((row) => ({
      id: row.id,
      licenceType: row.licenceType,
      licenceNumber: row.licenceNumber,
      issuingAuthority: row.issuingAuthority,
      issuedAt: row.issuedAt,
      expiresAt: row.expiresAt,
      evidenceUri: row.evidenceUri,
      verified: row.verifiedAt !== null,
      recordedByUserId: row.recordedByUserId,
      superseded: superseded.has(row.id),
      daysToExpiry: daysBetween(at, row.expiresAt),
    }))
    .sort((a, b) => b.expiresAt.getTime() - a.expiresAt.getTime() || a.id.localeCompare(b.id));
}

function summarizeSupplier(
  supplier: {
    id: string;
    name: string;
    legalName: string | null;
    authorized: boolean;
    active: boolean;
    serviceArea: string | null;
    contactName: string | null;
    contactPhone: string | null;
    paymentTermsDays: number;
    creditLimitMinor: number;
    licences: LicenceRow[];
  },
  at: Date,
  policy: SupplierCompliancePolicy,
  supersededIds: ReadonlySet<string>,
  timeZone: string | null = null
): SupplierSummary {
  // DEV-466: supersession is read across the whole register, as the write gates read it,
  // so a filing superseded from anywhere is marked here too.
  const licences = licenceViews(supplier.licences, at).map((licence) =>
    supersededIds.has(licence.id) ? { ...licence, superseded: true } : licence
  );
  // The same evidence and the same policy `assertSupplierEligible` decides on at every
  // write, so the badge and the refusal stay one decision.
  const evidence = licences.map((licence) => ({
    issuedAt: licence.issuedAt,
    timeZone,
    expiresAt: licence.expiresAt,
    verified: licence.verified,
    superseded: licence.superseded,
  }));
  const governing =
    licences.find(
      (licence) => licence.verified && !licence.superseded && licence.daysToExpiry >= 0
    ) ??
    licences[0] ??
    null;
  return {
    id: supplier.id,
    name: supplier.name,
    legalName: supplier.legalName,
    authorized: supplier.authorized,
    active: supplier.active,
    serviceArea: supplier.serviceArea,
    contactName: supplier.contactName,
    contactPhone: supplier.contactPhone,
    paymentTermsDays: supplier.paymentTermsDays,
    creditLimitMinor: supplier.creditLimitMinor,
    eligibility: eligibility(supplier, evidence, at, policy),
    governingLicence: governing,
    licences,
    compliance: {
      checked: policy.checksEnabled !== false,
      policyVersion: policy.version,
      licenceStatus: supplierLicenceStatus(evidence, at),
    },
  };
}

export async function listSuppliers(
  db: ScopedDb,
  scope: OrganizationScope,
  options: { at?: Date; includeInactive?: boolean } = {}
): Promise<SupplierSummary[]> {
  const at = options.at ?? new Date();
  const suppliers = await db.pharmacySupplier.findMany({
    where: {
      organizationId: scope.organizationId,
      ...(options.includeInactive ? {} : { active: true }),
    },
    include: { licences: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  const [policy, organization, supersededIds] = await Promise.all([
    readSupplierCompliancePolicy(db, scope.organizationId),
    db.organization.findUnique({ where: { id: scope.organizationId }, select: { timezone: true } }),
    supersededLicenceIds(
      db,
      scope.organizationId,
      suppliers.flatMap((supplier) => supplier.licences.map((licence) => licence.id))
    ),
  ]);
  return suppliers.map((supplier) =>
    summarizeSupplier(supplier, at, policy, supersededIds, organization?.timezone ?? null)
  );
}

// ---------------------------------------------------------------------------
// Pickers — every option the purchasing surfaces offer, resolved server-side
// ---------------------------------------------------------------------------

export type BranchOption = {
  id: string;
  code: string;
  name: string;
  city: string;
  defaultStockLocationId: string | null;
};

export type StockLocationOption = {
  id: string;
  branchId: string;
  code: string;
  name: string;
  kind: string;
  coldChain: boolean;
};

export type PackOption = {
  packLevelId: string;
  level: string;
  presentation: string;
  canonicalUnitsPerPack: number;
  /** "1 CARTON = 5 STRIPs = 50 units", ready to print beside the quantity field. */
  conversionLabel: string;
  /** UR1: this pack is below box level inside a larger pack, so it may be received untracked. */
  untrackedEligible: boolean;
};

export type MedicineOption = {
  id: string;
  productName: string;
  brandName: string | null;
  coldChain: boolean;
  controlled: boolean;
  packs: PackOption[];
};

export type ApproverOption = { id: string; name: string | null; email: string };

export type PurchasingWorkspace = {
  branches: BranchOption[];
  stockLocations: StockLocationOption[];
  medicines: MedicineOption[];
  hasMoreMedicines?: boolean;
  suppliers: SupplierSummary[];
  approvers: ApproverOption[];
  procurementApprovers: (ApproverOption & {
    branchIds: string[];
    soloBranchIds?: string[];
    soloOrganizationWide?: boolean;
  })[];
};

/**
 * True while the approval code the server would check is locked out after wrong
 * attempts. The server reads the lowest-id live code and refuses it until the lock
 * ends, so such a person cannot approve right now and is left out of the list.
 */
function approvalCodeLockedAt(
  user: {
    restaurantStaffProfiles?: { credentials: { id: string; lockedUntil: Date | null }[] }[];
  },
  at: Date
): boolean {
  const first = (user.restaurantStaffProfiles ?? [])
    .flatMap((profile) => profile.credentials)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  return Boolean(first?.lockedUntil && first.lockedUntil.getTime() > at.getTime());
}

/**
 * The people the goods-receiving page offers as "Approved by" for one branch: the
 * same people the server accepts. The workspace list already holds only active
 * staff with both purchasing rights and a usable approval code, with the branches
 * each may work at. Here that is narrowed to the chosen branch and the receiver is
 * left out, unless the receiver is the sole owner the server lets approve alone.
 */
export function approversForReceivingBranch(
  people: PurchasingWorkspace['procurementApprovers'],
  branchId: string,
  receiverId: string
): PurchasingWorkspace['procurementApprovers'] {
  return people.filter(
    (person) =>
      person.branchIds.includes(branchId) &&
      (person.id !== receiverId || Boolean(person.soloBranchIds?.includes(branchId)))
  );
}

const MEDICINE_PAGE_SIZE = 24;

export const purchasingMedicineInput = z.union([
  z
    .object({
      term: z.string().trim().max(160),
      offset: z.number().int().min(0).max(2_147_483_647).optional(),
    })
    .strict(),
  z.object({ ids: z.array(z.string().trim().min(1).max(200)).min(1).max(100) }).strict(),
]);

/**
 * Only the original full workspace omits the filter. A preview is the first
 * browse page. Keep closed pack versions so effectivePackLevels can relink
 * children to a revised parent. Never compute conversions for the lookahead.
 */
export async function purchasingMedicineOptions(
  db: ScopedDb,
  scope: OrganizationScope,
  input: z.infer<typeof purchasingMedicineInput> | undefined,
  at = new Date()
): Promise<{ medicines: MedicineOption[]; hasMore: boolean }> {
  const search = input && 'term' in input ? input : undefined;
  const ids = input && 'ids' in input ? input.ids : undefined;
  // Prisma contains uses ILIKE on PostgreSQL. Treat %, _ and \ as typed text.
  const contains = search?.term.replace(/[\\%_]/g, '\\$&');
  const medicines = await db.medicine.findMany({
    where: {
      organizationId: scope.organizationId,
      saleable: true,
      ...(ids && { id: { in: ids } }),
      ...(contains && {
        OR: [
          { productName: { contains, mode: 'insensitive' } },
          { brandName: { contains, mode: 'insensitive' } },
        ],
      }),
    },
    ...(search && { skip: search.offset ?? 0, take: MEDICINE_PAGE_SIZE + 1 }),
    orderBy: [{ productName: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      productName: true,
      brandName: true,
      coldChain: true,
      controlled: true,
      presentations: {
        orderBy: [{ presentation: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          presentation: true,
          packLevels: {
            select: {
              id: true,
              level: true,
              unitsPerParent: true,
              parentPackLevelId: true,
              effectiveFrom: true,
              effectiveTo: true,
              versionGroupId: true,
            },
          },
        },
      },
    },
  });
  const page = search ? medicines.slice(0, MEDICINE_PAGE_SIZE) : medicines;
  return {
    hasMore: medicines.length > page.length,
    medicines: page.map((medicine) => ({
      id: medicine.id,
      productName: medicine.productName,
      brandName: medicine.brandName,
      coldChain: medicine.coldChain,
      controlled: medicine.controlled,
      packs: medicine.presentations.flatMap((presentation) =>
        packConversions(presentation.packLevels as PackLevelNode[], at).map((conversion) => ({
          packLevelId: conversion.packLevelId,
          level: conversion.level,
          presentation: presentation.presentation,
          canonicalUnitsPerPack: conversion.canonicalUnitsPerPack,
          conversionLabel: packConversionLabel(
            conversion.level,
            conversion.chain,
            conversion.canonicalUnitsPerPack
          ),
          untrackedEligible: untrackedEligibility(
            presentation.packLevels as PackLevelNode[],
            conversion.packLevelId,
            at
          ).eligible,
        }))
      ),
    })),
  };
}

/**
 * Everything the four consoles need to render a picker, in one round trip.
 *
 * Clinical witnesses exclude the receiver. Procurement approvers include the
 * owner only when eligible for the solo exception; mutations still require
 * PIN reauthentication and authoritative scope checks.
 */
export async function purchasingWorkspace(
  db: ScopedDb,
  scope: OrganizationScope & { actorId?: string },
  options: { at?: Date; medicinePreview?: boolean } = {}
): Promise<PurchasingWorkspace> {
  const at = options.at ?? new Date();
  const [branches, stockLocations, catalogue, suppliers, approvers] = await Promise.all([
    db.pharmacyBranch.findMany({
      where: { organizationId: scope.organizationId, active: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, code: true, name: true, city: true, defaultStockLocationId: true },
    }),
    db.pharmacyStockLocation.findMany({
      where: { organizationId: scope.organizationId, active: true },
      orderBy: [{ branchId: 'asc' }, { name: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        branchId: true,
        code: true,
        name: true,
        kind: true,
        coldChain: true,
      },
    }),
    purchasingMedicineOptions(db, scope, options.medicinePreview ? { term: '' } : undefined, at),
    listSuppliers(db, scope, { at }),
    db.user.findMany({
      where: {
        organizationId: scope.organizationId,
        status: 'ACTIVE',
        restaurantStaffProfiles: {
          some: {
            status: 'ACTIVE',
            organizationId: scope.organizationId,
            credentials: {
              some: {
                organizationId: scope.organizationId,
                type: 'PIN',
                revokedAt: null,
                deviceId: null,
              },
            },
          },
        },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        status: true,
        organizationRole: {
          select: {
            key: true,
            isSystem: true,
            permissions: { select: { capability: true, effect: true } },
          },
        },
        permissionOverrides: {
          where: { OR: [{ expiresAt: null }, { expiresAt: { gt: at } }] },
          select: { capability: true, effect: true },
        },
        // Only read to leave out a locked approval code; never sent to the browser.
        restaurantStaffProfiles: {
          where: { status: 'ACTIVE', organizationId: scope.organizationId },
          select: {
            credentials: {
              where: {
                organizationId: scope.organizationId,
                type: 'PIN',
                revokedAt: null,
                deviceId: null,
              },
              orderBy: { id: 'asc' },
              take: 1,
              select: { id: true, lockedUntil: true },
            },
          },
        },
      },
    }),
  ]);

  const eligibleApprovers = [];
  const procurementApprovers: PurchasingWorkspace['procurementApprovers'] = [];
  for (const user of approvers) {
    // Clinical witnesses and procurement approvers are different capabilities.
    // Retain the existing clinical projection for controlled receipt callers.
    if (
      user.id !== scope.actorId &&
      // Keep the clinical subject identical to its historical (ID-only) shape.
      (await can(subjectFromSession({ id: user.id }), 'pharmacy:dispense', undefined, {
        db,
        now: at,
      }))
    )
      eligibleApprovers.push(user);
    if (
      !approvalCodeLockedAt(user, at) &&
      procurementGrantedForUser(user) &&
      (await actorCanApprovePurchase(db, user.id, at))
    ) {
      const person = {
        id: user.id,
        name: user.name,
        email: user.email,
        branchIds: await procurementBranchIds(db, scope.organizationId, user.id),
      };
      if (user.id !== scope.actorId) {
        procurementApprovers.push(person);
      } else {
        const soloOrganizationWide = await soloOwnerApprovalAllowed(
          db,
          scope.organizationId,
          user.id
        );
        // Nobody else active in the tenant means nobody else at any branch.
        const soloBranchIds = soloOrganizationWide
          ? branches.map((branch) => branch.id)
          : (
              await Promise.all(
                branches.map(async (branch) =>
                  (await soloOwnerApprovalAllowed(db, scope.organizationId, user.id, branch.id))
                    ? branch.id
                    : null
                )
              )
            ).filter((branchId): branchId is string => branchId !== null);
        if (soloOrganizationWide || soloBranchIds.length) {
          procurementApprovers.push({ ...person, soloOrganizationWide, soloBranchIds });
        }
      }
    }
  }
  return {
    branches,
    stockLocations,
    suppliers,
    approvers: eligibleApprovers.map(({ id, name, email }) => ({ id, name, email })),
    procurementApprovers,
    medicines: catalogue.medicines,
    ...(options.medicinePreview && { hasMoreMedicines: catalogue.hasMore }),
  };
}

// ---------------------------------------------------------------------------
// PUR-02 — requisitions, quotes, purchase orders
// ---------------------------------------------------------------------------

export async function listRequisitions(db: ScopedDb, scope: PurchasingOrderScope) {
  return db.pharmacyRequisition.findMany({
    where: { organizationId: scope.organizationId, ...orderBranchFilter(scope) },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    include: {
      branch: { select: { id: true, name: true } },
      lines: {
        orderBy: { lineNumber: 'asc' },
        include: { medicine: { select: { id: true, productName: true } } },
      },
      quotes: {
        orderBy: [{ quotedAt: 'desc' }, { id: 'desc' }],
        include: {
          supplier: { select: { id: true, name: true } },
          lines: { orderBy: { id: 'asc' } },
        },
      },
      purchaseOrders: {
        where: orderBranchFilter(scope),
        select: { id: true, reference: true, status: true },
      },
    },
  });
}

export type RequisitionDetail = Awaited<ReturnType<typeof listRequisitions>>[number];

export function purchaseOrderScopeWhere(scope: PurchasingOrderScope) {
  return {
    organizationId: scope.organizationId,
    ...orderBranchFilter(scope),
    AND: [
      {
        OR: [
          { requisitionId: null },
          { requisition: { branchId: null } },
          { requisition: { branchId: { in: scope.branchIds } } },
        ],
      },
    ],
  };
}

export async function listPurchaseOrders(db: ScopedDb, scope: PurchasingOrderScope) {
  return db.pharmacyPurchaseOrder.findMany({
    where: purchaseOrderScopeWhere(scope),
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    include: {
      supplier: { select: { id: true, name: true, authorized: true } },
      branch: { select: { id: true, name: true } },
      requisition: { select: { id: true, reference: true, requestedByUserId: true } },
      lines: {
        orderBy: { lineNumber: 'asc' },
        include: {
          // #718: the receiving bench lets non-drug lines arrive without batch, expiry or MRP.
          medicine: { select: { id: true, productName: true, productFamily: true } },
          packLevel: { select: { id: true, level: true } },
        },
      },
      approvals: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] },
      goodsReceipts: {
        orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
        select: { id: true, reference: true, status: true, receivedAt: true },
      },
    },
  });
}

export type PurchaseOrderDetail = Awaited<ReturnType<typeof listPurchaseOrders>>[number];

// ---------------------------------------------------------------------------
// PUR-02 receiving / PUR-04 exceptions / PUR-05 direct purchase
// ---------------------------------------------------------------------------

export async function listGoodsReceipts(db: ScopedDb, scope: BranchScope) {
  const receipts = await db.pharmacyGoodsReceipt.findMany({
    where: { organizationId: scope.organizationId, branchId: scope.branchId },
    orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
    include: {
      supplier: { select: { id: true, name: true } },
      purchaseOrder: { select: { id: true, reference: true, status: true } },
      lines: {
        orderBy: { lineNumber: 'asc' },
        include: {
          medicine: { select: { id: true, productName: true, controlled: true } },
          packLevel: { select: { id: true, level: true } },
          stockLocation: { select: { id: true, name: true } },
          quarantineLocation: { select: { id: true, name: true } },
        },
      },
      exceptions: { orderBy: [{ raisedAt: 'asc' }, { id: 'asc' }] },
    },
  });
  const keys = receipts
    .filter((receipt) => receipt.status === 'POSTED')
    .flatMap((receipt) => goodsReceiptMovementKeys(receipt.lines.map((line) => line.id)));
  const movements = keys.length
    ? await db.pharmacyStockMovement.findMany({
        where: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          idempotencyKey: { in: keys },
        },
        select: { id: true, idempotencyKey: true },
      })
    : [];
  const purchases = movements.length
    ? await db.pharmacyControlledRegisterEntry.findMany({
        where: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          entryKind: 'PURCHASE',
          stockMovementId: { in: movements.map((movement) => movement.id) },
        },
        select: { stockMovementId: true },
      })
    : [];
  const purchaseMovementIds = new Set(purchases.map((entry) => entry.stockMovementId));
  const registeredKeys = new Set(
    movements
      .filter((movement) => purchaseMovementIds.has(movement.id))
      .map((m) => m.idempotencyKey)
  );
  return receipts.map((receipt) => ({
    ...receipt,
    reversalRequiresWitness:
      receipt.status === 'POSTED' &&
      goodsReceiptMovementKeys(receipt.lines.map((line) => line.id)).some((key) =>
        registeredKeys.has(key)
      ),
  }));
}

export type GoodsReceiptDetail = Awaited<ReturnType<typeof listGoodsReceipts>>[number];

/**
 * PUR-04 — the review queue, with enough context beside each row to act on it.
 * `listReceivingExceptions` in the goods-receipt service is the acceptance
 * query and returns bare rows; the console needs to say *which* medicine on
 * *which* receipt, so it joins rather than re-deciding anything.
 */
export async function listReceivingExceptionQueue(
  db: ScopedDb,
  scope: BranchScope,
  filter: { status?: 'OPEN' | 'RESOLVED' } = {}
) {
  return db.pharmacyReceivingException.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: filter.status ?? 'OPEN',
    },
    orderBy: [{ raisedAt: 'asc' }, { id: 'asc' }],
    include: {
      goodsReceipt: {
        select: {
          id: true,
          reference: true,
          status: true,
          supplier: { select: { id: true, name: true } },
        },
      },
      goodsReceiptLine: {
        select: {
          id: true,
          lineNumber: true,
          batchNumber: true,
          medicine: { select: { id: true, productName: true } },
        },
      },
    },
  });
}

export type ReceivingExceptionRow = Awaited<ReturnType<typeof listReceivingExceptionQueue>>[number];

/**
 * PUR-02/PUR-04 — the stock a receipt actually produced, read back from the
 * PH-INV ledger rather than from the receipt document. This is the difference
 * between "we filed a receipt" and "the stock is visible", which is exactly the
 * distinction the acceptance walk turns on.
 */
export async function lotsFromReceipt(db: ScopedDb, scope: BranchScope, goodsReceiptId: string) {
  const lines = await db.pharmacyGoodsReceiptLine.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      goodsReceiptId,
      inventoryLotId: { not: null },
    },
    orderBy: { lineNumber: 'asc' },
    select: {
      lineNumber: true,
      batchNumber: true,
      medicine: { select: { id: true, productName: true } },
      inventoryLot: {
        select: {
          id: true,
          printedMrpMinor: true,
          unitCostMinor: true,
          unitsPerPack: true,
          receivedExpiresAt: true,
          batch: { select: { batchNumber: true, expiresAt: true, state: true } },
          balances: {
            select: { disposition: true, onHandUnits: true, location: { select: { name: true } } },
          },
        },
      },
    },
  });
  return lines.filter((line) => line.inventoryLot !== null);
}

// ---------------------------------------------------------------------------
// PUR-06 — returns, expiry claims and the credit position
// ---------------------------------------------------------------------------

export type ReturnWindowState = 'OPEN' | 'CLOSING' | 'CLOSED';

/**
 * PUR-06 — how much of the supplier's window is left. `assertReturnWindowOpen`
 * refuses a dispatch after the deadline, so a board that only said "open" would
 * hand the operator a submission that cannot be completed; CLOSING is the
 * seven-day warning that makes the deadline actionable while it still is.
 */
export function returnWindowState(
  returnWindowEndsAt: Date,
  at: Date,
  timeZone?: string | null
): ReturnWindowState {
  return windowStateFromDays(returnWindowDaysLeft(returnWindowEndsAt, at, timeZone));
}

function windowStateFromDays(days: number): ReturnWindowState {
  if (days < 0) return 'CLOSED';
  return days <= 7 ? 'CLOSING' : 'OPEN';
}

/** Inclusive source dates; page omission preserves the existing array contract. */
export const purchasingReadBoundsSchema = z
  .object({
    from: z.date().optional(),
    to: z.date().optional(),
    page: z
      .object({
        limit: z.number().int().min(1).max(100).default(50),
        after: z
          .object({ at: z.date(), id: z.string().trim().min(1).max(128) })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(({ from, to }) => !from || !to || from <= to, {
    message: 'From must be on or before To.',
    path: ['to'],
  });

export type PurchasingReadBounds = z.input<typeof purchasingReadBoundsSchema>;
export type PurchasingReadCursor = { at: Date; id: string };
export type PurchasingReadPage<T> = {
  rows: T[];
  /** Observation time only: dates filter documents, never reconstruct allocation history. */
  observedAt: Date;
  coverage: 'complete' | 'partial';
  cap: { limit: number; max: 100 };
  truncated: boolean;
  nextCursor: PurchasingReadCursor | null;
  bounds: { from: Date | null; to: Date | null };
  dateBasis: 'createdAt' | 'receivedAt';
  snapshot: 'live';
};
type ReadBounds = z.output<typeof purchasingReadBoundsSchema>;
type PagedBounds = PurchasingReadBounds & { page: NonNullable<PurchasingReadBounds['page']> };
type LegacyBounds = PurchasingReadBounds & { page?: undefined };

function readDateBounds(options: ReadBounds) {
  return options.from || options.to ? { gte: options.from, lte: options.to } : undefined;
}

function readPage<T>(
  rows: T[],
  options: ReadBounds,
  dateBasis: PurchasingReadPage<T>['dateBasis'],
  cursor: (row: T) => PurchasingReadCursor
): T[] | PurchasingReadPage<T> {
  if (!options.page) return rows;
  const { limit, after } = options.page;
  const truncated = rows.length > limit;
  const selected = rows.slice(0, limit);
  return {
    rows: selected,
    observedAt: new Date(),
    // A terminal later page does not include the earlier pages. No total/count query is implied.
    coverage: !after && !truncated ? 'complete' : 'partial',
    cap: { limit, max: 100 },
    truncated,
    nextCursor: truncated ? cursor(selected[selected.length - 1]!) : null,
    bounds: { from: options.from ?? null, to: options.to ?? null },
    dateBasis,
    snapshot: 'live',
  };
}

async function purchaseReturnRows(db: ScopedDb, scope: BranchScope, options: ReadBounds, at: Date) {
  const after = options.page?.after;
  const returns = await db.pharmacyPurchaseReturn.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      createdAt: readDateBounds(options),
      // Keyset predicates need no cursor lookup, including for foreign/deleted cursor IDs.
      ...(after
        ? { OR: [{ createdAt: { lt: after.at } }, { createdAt: after.at, id: { lt: after.id } }] }
        : {}),
    },
    ...(options.page ? { take: options.page.limit + 1 } : {}),
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    include: {
      supplier: { select: { id: true, name: true } },
      lines: {
        orderBy: { lineNumber: 'asc' },
        include: {
          lot: {
            select: {
              id: true,
              unitCostMinor: true,
              receivedExpiresAt: true,
              batch: {
                select: {
                  batchNumber: true,
                  expiresAt: true,
                  medicine: { select: { id: true, productName: true, controlled: true } },
                },
              },
            },
          },
          location: { select: { id: true, name: true } },
        },
      },
      debitNotes: {
        orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
        include: { allocations: true },
      },
    },
  });

  if (returns.length === 0) return [];
  const organization = await db.organization.findUnique({
    where: { id: scope.organizationId },
    select: { timezone: true },
  });
  const returnWindowTimeZone = organization?.timezone ?? 'UTC';
  return returns.map((row) => ({
    ...row,
    returnWindowTimeZone,
    lines: row.lines.map((line) => {
      const daysToWindowEnd = returnWindowDaysLeft(
        line.returnWindowEndsAt,
        at,
        returnWindowTimeZone
      );
      return { ...line, windowState: windowStateFromDays(daysToWindowEnd), daysToWindowEnd };
    }),
    debitNotes: row.debitNotes.map((note) => ({
      ...note,
      position: creditPosition({
        expectedCreditMinor: note.expectedCreditMinor,
        allocations: note.allocations,
        cancelled: note.status === 'CANCELLED',
      }),
    })),
    /** The soonest deadline on the document, which is the one that binds it. */
    earliestWindowEndsAt: row.lines.reduce<Date | null>(
      (soonest, line) =>
        soonest === null || line.returnWindowEndsAt < soonest ? line.returnWindowEndsAt : soonest,
      null
    ),
  }));
}

export type PurchaseReturnDetail = Awaited<ReturnType<typeof purchaseReturnRows>>[number];

export function listPurchaseReturns(
  db: ScopedDb,
  scope: BranchScope,
  options: PagedBounds & { at?: Date }
): Promise<PurchasingReadPage<PurchaseReturnDetail>>;
export function listPurchaseReturns(
  db: ScopedDb,
  scope: BranchScope,
  options?: LegacyBounds & { at?: Date }
): Promise<PurchaseReturnDetail[]>;
export function listPurchaseReturns(
  db: ScopedDb,
  scope: BranchScope,
  options: PurchasingReadBounds & { at?: Date }
): Promise<PurchaseReturnDetail[] | PurchasingReadPage<PurchaseReturnDetail>>;
export async function listPurchaseReturns(
  db: ScopedDb,
  scope: BranchScope,
  options: PurchasingReadBounds & { at?: Date } = {}
) {
  const { at, ...bounds } = options;
  const parsed = purchasingReadBoundsSchema.parse(bounds);
  const rows = await purchaseReturnRows(db, scope, parsed, at ?? new Date());
  return readPage(rows, parsed, 'createdAt', (row) => ({ at: row.createdAt, id: row.id }));
}

/** Ordinary return quantities and whole reviewed held lines offered by lot and bin. */
export async function listReturnableLots(db: ScopedDb, scope: BranchScope) {
  const authorizations = await eligibleHeldSupplierReturns(db, scope);
  const balances = await db.pharmacyStockBalance.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      onHandUnits: { gt: 0 },
      OR: [
        { disposition: 'AVAILABLE' },
        ...authorizations.map(({ inventoryLotId, stockLocationId, disposition }) => ({
          inventoryLotId,
          stockLocationId,
          disposition,
        })),
      ],
    },
    orderBy: [{ inventoryLotId: 'asc' }, { stockLocationId: 'asc' }],
    select: {
      disposition: true,
      onHandUnits: true,
      location: { select: { id: true, name: true } },
      lot: {
        select: {
          id: true,
          unitCostMinor: true,
          receivedExpiresAt: true,
          batch: {
            select: {
              batchNumber: true,
              expiresAt: true,
              medicine: { select: { id: true, productName: true } },
            },
          },
        },
      },
    },
  });
  const binKey = (lotId: string, binId: string) => JSON.stringify([lotId, binId]);
  type HeldOption = Pick<HeldReturnAuthorization, 'supplierId' | 'quantityUnits' | 'disposition'>;
  const heldByBin = new Map<string, HeldOption[]>();
  for (const {
    inventoryLotId,
    stockLocationId,
    supplierId,
    quantityUnits,
    disposition,
  } of authorizations) {
    const key = binKey(inventoryLotId, stockLocationId);
    const options = heldByBin.get(key) ?? [];
    options.push({ supplierId, quantityUnits, disposition });
    heldByBin.set(key, options);
  }
  type ReturnableLot = Omit<(typeof balances)[number], 'disposition'> & {
    approvedHeldReturns: HeldOption[];
  };
  const rows = new Map<string, ReturnableLot>();
  for (const { lot, location, disposition, onHandUnits } of balances) {
    const key = binKey(lot.id, location.id);
    const row = rows.get(key) ?? {
      lot,
      location,
      onHandUnits: 0,
      approvedHeldReturns: heldByBin.get(key) ?? [],
    };
    if (disposition === 'AVAILABLE') row.onHandUnits = onHandUnits;
    rows.set(key, row);
  }
  return [...rows.values()];
}

/**
 * PUR-02 receiving — what a scan or a typed search resolves to.
 *
 * A goods-in bench is operated with a barcode scanner, which is a keyboard: it
 * types a code and presses Enter. Resolving that code here means the bench can
 * jump straight to the line the carton belongs to instead of reading down an
 * order looking for it. A code that resolves to nothing is reported as such
 * rather than silently matching nothing — UX rule 9's error state.
 */
export type ScanResolution =
  | { kind: 'barcode'; medicineId: string; packLevelId: string | null; label: string }
  | {
      kind: 'gs1';
      medicineId: string | null;
      packLevelId: string | null;
      label: string;
      gtin: string;
      batch: string | null;
      expiryDate: string | null;
      rawExpiry: string | null;
      serial: string | null;
      /** SSCC of a GS1-128 tertiary carton, when the label carries one. */
      sscc: string | null;
      /** Packs in a GS1-128 logistic unit (AI 37), when the label carries one. */
      cartonCount: number | null;
      warnings: readonly Gs1Warning[];
    }
  | { kind: 'medicine'; medicineId: string; packLevelId: null; label: string }
  | { kind: 'manual'; label: string; reason: string }
  | { kind: 'unresolved'; label: string };

async function barcodeForCodes(db: ScopedDb, scope: OrganizationScope, codes: string[]) {
  return db.medicineBarcode.findFirst({
    where: {
      organizationId: scope.organizationId,
      normalizedCode: { in: codes.map((code) => normalizeMedicineText(code)) },
      presentation: { medicine: { saleable: true } },
    },
    select: {
      packLevelId: true,
      presentation: { select: { medicineId: true, medicine: { select: { productName: true } } } },
    },
  });
}

export async function resolveScan(
  db: ScopedDb,
  scope: OrganizationScope,
  raw: string
): Promise<ScanResolution> {
  const term = raw.trim();
  if (!term) return { kind: 'unresolved', label: '' };

  const parsed = parseGs1DataMatrix(term);
  if (parsed.kind === 'invalid') return { kind: 'manual', label: term, reason: parsed.reason };
  if (parsed.kind === 'parsed') {
    const codes = [parsed.fields.gtin, parsed.fields.gtin13].filter((code): code is string =>
      Boolean(code)
    );
    const linked = await barcodeForCodes(db, scope, codes);
    return {
      kind: 'gs1',
      medicineId: linked?.presentation.medicineId ?? null,
      packLevelId: linked?.packLevelId ?? null,
      label: linked?.presentation.medicine.productName ?? parsed.fields.gtin,
      gtin: parsed.fields.gtin,
      batch: parsed.fields.batch,
      expiryDate: parsed.fields.expiryDate,
      rawExpiry: parsed.fields.expiry,
      serial: parsed.fields.serial,
      sscc: parsed.fields.sscc ?? null,
      cartonCount: parsed.fields.count ?? null,
      warnings: parsed.fields.warnings,
    };
  }

  const barcode = await db.medicineBarcode.findFirst({
    where: {
      organizationId: scope.organizationId,
      normalizedCode: normalizeMedicineText(term),
      presentation: { medicine: { saleable: true } },
    },
    select: {
      packLevelId: true,
      presentation: { select: { medicineId: true, medicine: { select: { productName: true } } } },
    },
  });
  if (barcode) {
    return {
      kind: 'barcode',
      medicineId: barcode.presentation.medicineId,
      packLevelId: barcode.packLevelId,
      label: barcode.presentation.medicine.productName,
    };
  }

  // DEV-734: a product chosen from the live list submits its full name, so an exact
  // name wins over an earlier-sorting name that merely contains it.
  const byName = (productName: { equals: string } | { contains: string }) =>
    db.medicine.findFirst({
      where: {
        organizationId: scope.organizationId,
        saleable: true,
        productName: { ...productName, mode: 'insensitive' },
      },
      orderBy: [{ productName: 'asc' }, { id: 'asc' }],
      select: { id: true, productName: true },
    });
  const medicine = (await byName({ equals: term })) ?? (await byName({ contains: term }));
  if (medicine) {
    return {
      kind: 'medicine',
      medicineId: medicine.id,
      packLevelId: null,
      label: medicine.productName,
    };
  }
  return { kind: 'unresolved', label: term };
}

async function supplierCreditRows(db: ScopedDb, scope: BranchScope, options: ReadBounds) {
  const after = options.page?.after;
  return db.pharmacySupplierCredit.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      receivedAt: readDateBounds(options),
      ...(after
        ? { OR: [{ receivedAt: { lt: after.at } }, { receivedAt: after.at, id: { lt: after.id } }] }
        : {}),
    },
    ...(options.page ? { take: options.page.limit + 1 } : {}),
    orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
    include: {
      supplier: { select: { id: true, name: true } },
      allocations: true,
    },
  });
}

export type SupplierCreditDetail = Awaited<ReturnType<typeof supplierCreditRows>>[number];
export function listSupplierCredits(
  db: ScopedDb,
  scope: BranchScope,
  options: PagedBounds
): Promise<PurchasingReadPage<SupplierCreditDetail>>;
export function listSupplierCredits(
  db: ScopedDb,
  scope: BranchScope,
  options?: LegacyBounds
): Promise<SupplierCreditDetail[]>;
export function listSupplierCredits(
  db: ScopedDb,
  scope: BranchScope,
  options: PurchasingReadBounds
): Promise<SupplierCreditDetail[] | PurchasingReadPage<SupplierCreditDetail>>;
export async function listSupplierCredits(
  db: ScopedDb,
  scope: BranchScope,
  options: PurchasingReadBounds = {}
) {
  const parsed = purchasingReadBoundsSchema.parse(options);
  const rows = await supplierCreditRows(db, scope, parsed);
  return readPage(rows, parsed, 'receivedAt', (row) => ({ at: row.receivedAt, id: row.id }));
}
