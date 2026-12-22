/**
 * PLAT-03 — the twelve-step pharmacy onboarding readiness gates of PRD §6.1.
 *
 * The design rule this module exists to enforce is the acceptance criterion:
 * *seed data cannot fake readiness*. A `pharmacy_onboarding_gate_states` row is
 * therefore a **claim** an operator recorded, never the verdict. Readiness is
 * recomputed on every read by {@link evaluatePharmacyReadiness}, which:
 *
 * - answers each *evidence-backed* gate from the underlying data alone, so a
 *   stored PASSED with nothing behind it is downgraded to FAILED; and
 * - accepts an *attested* gate's PASSED claim only when it carries both an
 *   evidence reference and the actor who recorded it, so a bulk seed writing
 *   bare statuses cannot move one.
 *
 * Six gates have real data to derive from today. The other six are console
 * steps whose backing surfaces do not exist yet; they stay explicitly
 * NOT_STARTED rather than being quietly assumed complete, which is what keeps
 * `assertActivationReady` fail-closed for pharmacy organizations.
 */
import type { PrismaClient } from '@/generated/prisma/client';
import {
  isPackageCompatibleWithVertical,
  PHARMACY_OPT_IN_ROLE_KEYS,
  roleTemplatesForVertical,
} from '@/lib/vertical-catalog';

import { pharmacyApprovalStatus, type PharmacyApprovalStatus } from './approval-status';
import {
  assertStoredBranchMayOperate,
  BranchOperationDeniedError,
  storedBranchMayOperateQuietly,
} from './regulatory';
import { regulatoryProfileInForceWhere } from './regulatory-start';
import { readSupplierCompliancePolicy } from './supplier-compliance-policy';

export type PharmacyOnboardingGate =
  | 'ORG_TYPE'
  | 'LEGAL_BUSINESS'
  | 'LAUNCH_JURISDICTION'
  | 'PREMISES_AND_LICENCES'
  | 'BRANCHES_AND_LOCATIONS'
  | 'COMMERCIAL_PACKAGE'
  | 'OWNER_AND_ROLE_TEMPLATES'
  | 'MEDICINE_CATALOG_READINESS'
  | 'OPENING_STOCK_READINESS'
  | 'PARTIES_AND_BALANCES'
  | 'DEVICES_AND_DOCUMENTS'
  | 'READINESS_AND_PARALLEL_RUN';

export type PharmacyOnboardingGateStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'PASSED' | 'FAILED';

export type PharmacyOnboardingStep = {
  gate: PharmacyOnboardingGate;
  /** 1-based position in the PRD §6.1 walk. */
  step: number;
  label: string;
  /** P0 gates block activation; every §6.1 step is P0 in the PRD. */
  p0: boolean;
  /**
   * True when the platform can answer this gate from data. Evidence-backed
   * gates ignore the stored claim entirely; attested gates are the console
   * steps that have no backing surface yet.
   */
  evidenceBacked: boolean;
};

/** The twelve steps of PRD §6.1 PLAT-03, in the order the operator walks them. */
export const PHARMACY_ONBOARDING_STEPS: readonly PharmacyOnboardingStep[] = [
  { gate: 'ORG_TYPE', step: 1, label: 'Organization type', p0: true, evidenceBacked: false },
  { gate: 'LEGAL_BUSINESS', step: 2, label: 'Legal business', p0: true, evidenceBacked: false },
  {
    gate: 'LAUNCH_JURISDICTION',
    step: 3,
    label: 'Launch jurisdiction',
    p0: true,
    evidenceBacked: false,
  },
  {
    gate: 'PREMISES_AND_LICENCES',
    step: 4,
    label: 'Premises and licences',
    p0: true,
    evidenceBacked: true,
  },
  {
    gate: 'BRANCHES_AND_LOCATIONS',
    step: 5,
    label: 'Branches and locations',
    p0: true,
    evidenceBacked: false,
  },
  {
    gate: 'COMMERCIAL_PACKAGE',
    step: 6,
    label: 'Commercial package',
    p0: true,
    evidenceBacked: true,
  },
  {
    gate: 'OWNER_AND_ROLE_TEMPLATES',
    step: 7,
    label: 'Owner and role templates',
    p0: true,
    evidenceBacked: true,
  },
  {
    gate: 'MEDICINE_CATALOG_READINESS',
    step: 8,
    label: 'Medicine catalog readiness',
    p0: true,
    evidenceBacked: true,
  },
  {
    gate: 'OPENING_STOCK_READINESS',
    step: 9,
    label: 'Opening stock readiness',
    p0: true,
    evidenceBacked: true,
  },
  {
    gate: 'PARTIES_AND_BALANCES',
    step: 10,
    label: 'Parties and balances',
    p0: true,
    evidenceBacked: true,
  },
  {
    gate: 'DEVICES_AND_DOCUMENTS',
    step: 11,
    label: 'Devices and documents',
    p0: true,
    evidenceBacked: false,
  },
  {
    gate: 'READINESS_AND_PARALLEL_RUN',
    step: 12,
    label: 'Readiness and parallel run',
    p0: true,
    evidenceBacked: false,
  },
];

const STEP_BY_GATE = new Map(PHARMACY_ONBOARDING_STEPS.map((step) => [step.gate, step]));

export function pharmacyOnboardingStep(gate: PharmacyOnboardingGate): PharmacyOnboardingStep {
  const step = STEP_BY_GATE.get(gate);
  if (!step) throw new Error(`Unknown pharmacy onboarding gate: ${gate}`);
  return step;
}

/** The stored claim for one gate, as recorded by an operator. */
export type PharmacyGateClaim = {
  gate: PharmacyOnboardingGate;
  status: PharmacyOnboardingGateStatus;
  evidenceRef?: string | null;
  actorId?: string | null;
  recordedAt?: Date | null;
};

export type PharmacyGateResult = PharmacyOnboardingStep & {
  status: PharmacyOnboardingGateStatus;
  /** The status the operator claimed, kept so a downgrade is visible and not silent. */
  claimedStatus: PharmacyOnboardingGateStatus;
  evidenceRef: string | null;
  actorId: string | null;
  recordedAt: Date | null;
  /** Why the evaluated status differs from the claim, when it does. */
  downgradeReason: 'EVIDENCE_ABSENT' | 'ATTESTATION_INCOMPLETE' | null;
};

export type PharmacyReadiness = {
  organizationId: string;
  gates: readonly PharmacyGateResult[];
  /** Every P0 gate evaluated to PASSED. */
  ready: boolean;
  /** P0 gates that are not PASSED, in walk order. */
  blocking: readonly PharmacyOnboardingGate[];
  /** DEV-753: false only when supplier checks are turned off. Absent reads as on. */
  supplierChecksEnabled?: boolean;
  /**
   * Step 4 is judged on every active branch, not on whichever branch holds the
   * newest profile: how many of them may operate today, out of how many are active.
   */
  branchLicence?: BranchLicenceCount;
};

export type BranchLicenceCount = { operating: number; total: number };

/** "2 of 3 branches" — the owner's view of how many branches may sell today. */
export function branchLicenceSummary({ operating, total }: BranchLicenceCount): string {
  return `${operating} of ${total} ${total === 1 ? 'branch' : 'branches'}`;
}

function nonEmpty(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Resolve one gate from its claim and, for an evidence-backed gate, the answer
 * the evidence query gave.
 *
 * Kept pure and exported so the downgrade rules are testable without a database
 * and so a caller cannot reach readiness by any other route.
 */
export function evaluateGate(
  step: PharmacyOnboardingStep,
  claim: PharmacyGateClaim | undefined,
  evidenceSatisfied: boolean | null
): PharmacyGateResult {
  const claimedStatus = claim?.status ?? 'NOT_STARTED';
  const base = {
    ...step,
    claimedStatus,
    evidenceRef: claim?.evidenceRef ?? null,
    actorId: claim?.actorId ?? null,
    recordedAt: claim?.recordedAt ?? null,
  };

  if (step.evidenceBacked) {
    // The data is the answer. A PASSED claim the query contradicts is not
    // ignored, it is recorded as FAILED: somebody asserted something untrue.
    if (evidenceSatisfied) return { ...base, status: 'PASSED', downgradeReason: null };
    return claimedStatus === 'PASSED'
      ? { ...base, status: 'FAILED', downgradeReason: 'EVIDENCE_ABSENT' }
      : { ...base, status: claimedStatus, downgradeReason: null };
  }

  // An attested gate has no backing surface yet, so the claim stands — but only
  // if it was actually attested. A seeded status with no evidence reference and
  // no actor never counts as PASSED.
  if (claimedStatus === 'PASSED' && !(nonEmpty(base.evidenceRef) && nonEmpty(base.actorId))) {
    return { ...base, status: 'NOT_STARTED', downgradeReason: 'ATTESTATION_INCOMPLETE' };
  }
  return { ...base, status: claimedStatus, downgradeReason: null };
}

/** The evidence answers for the six gates the platform can derive today. */
export type PharmacyReadinessEvidence = Partial<
  Record<PharmacyOnboardingGate, boolean | null | undefined>
>;

export function evaluateReadiness(
  organizationId: string,
  claims: readonly PharmacyGateClaim[],
  evidence: PharmacyReadinessEvidence
): PharmacyReadiness {
  const claimByGate = new Map(claims.map((claim) => [claim.gate, claim]));
  const gates = PHARMACY_ONBOARDING_STEPS.map((step) =>
    evaluateGate(step, claimByGate.get(step.gate), evidence[step.gate] ?? false)
  );
  const blocking = gates
    .filter((gate) => gate.p0 && gate.status !== 'PASSED')
    .map((gate) => gate.gate);
  return { organizationId, gates, ready: blocking.length === 0, blocking };
}

/**
 * Run the evidence queries for one organization and evaluate all twelve gates.
 *
 * Every query below is scoped by `organizationId`; the tenant boundary is still
 * forced row-level security, and this function never widens it.
 */
export async function evaluatePharmacyReadiness(
  db: PrismaClient,
  organizationId: string,
  at: Date = new Date(),
  options: { everyBranch?: boolean } = {}
): Promise<PharmacyReadiness> {
  // Owner / Operator and Pharmacist and cashier are opt-in, never activation prerequisites.
  const requiredRoleKeys = roleTemplatesForVertical('PHARMACY')
    .filter((template) => !PHARMACY_OPT_IN_ROLE_KEYS.has(template.key))
    .map((template) => template.key);
  // DEV-753: the owner's supplier checks. Never rejects; a missing or unreadable row is on.
  const supplierPolicy = readSupplierCompliancePolicy(db, organizationId);

  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { packageId: true, package: { select: { vertical: true } }, timezone: true },
  });
  // DEV-298: a profile dated today is in force from the workspace's local midnight.
  const timeZone = organization?.timezone;

  const [claims, branch, seededRoleKeys, catalogReady, receivedLotCount, supplierCount] =
    await Promise.all([
      db.pharmacyOnboardingGateState.findMany({
        where: { organizationId },
        select: { gate: true, status: true, evidenceRef: true, actorId: true, recordedAt: true },
      }),
      // Activation and approval answer the licences gate per branch: the organization
      // is ready when at least one branch has an effective profile that PLAT-02 allows
      // to operate. Pick the branch that owns the most recent effective profile.
      db.branchRegulatoryProfile.findFirst({
        where: {
          organizationId,
          branch: { active: true },
          ...regulatoryProfileInForceWhere(at, timeZone),
        },
        select: { branchId: true },
        orderBy: { effectiveFrom: 'desc' },
      }),
      // "Roles seeded" means the vertical's own role templates are present, not
      // merely that the organization has some roles from another vertical.
      db.organizationRole.count({
        where: { organizationId, key: { in: requiredRoleKeys } },
      }),
      medicineCatalogReady(db, organizationId, at),
      // INV-01 receipt: a lot exists but is only opening stock once received.
      db.pharmacyInventoryLot.count({ where: { organizationId, receivedAt: { not: null } } }),
      // With supplier checks off, an active supplier counts whether or not it is authorized.
      supplierPolicy.then(({ checksEnabled }) =>
        db.pharmacySupplier.count({
          where: checksEnabled
            ? { organizationId, authorized: true, active: true }
            : { organizationId, active: true },
        })
      ),
    ]);

  // The owner's readiness screen asks for every active branch; activation, the
  // approval queue and the setup evaluator keep the one-branch answer above.
  const branchLicence = options.everyBranch
    ? await countOperatingBranches(db, organizationId, at, timeZone)
    : undefined;

  const evidence: PharmacyReadinessEvidence = {
    PREMISES_AND_LICENCES: branchLicence
      ? branchLicence.total > 0 && branchLicence.operating === branchLicence.total
      : branch
        ? await branchMayOperate(db, organizationId, branch.branchId, at, timeZone)
        : false,
    COMMERCIAL_PACKAGE: Boolean(
      organization?.packageId &&
      isPackageCompatibleWithVertical(organization.package?.vertical ?? 'AGENCY', 'PHARMACY')
    ),
    OWNER_AND_ROLE_TEMPLATES:
      requiredRoleKeys.length > 0 && seededRoleKeys >= requiredRoleKeys.length,
    MEDICINE_CATALOG_READINESS: catalogReady,
    OPENING_STOCK_READINESS: receivedLotCount > 0,
    PARTIES_AND_BALANCES: supplierCount > 0,
  };

  return {
    ...evaluateReadiness(organizationId, claims as PharmacyGateClaim[], evidence),
    supplierChecksEnabled: (await supplierPolicy).checksEnabled,
    ...(branchLicence ? { branchLicence } : {}),
  };
}

/**
 * For display only: how many active branches may operate today. Uses the quiet
 * check, so opening the readiness screen never writes a denial audit row.
 */
async function countOperatingBranches(
  db: PrismaClient,
  organizationId: string,
  at: Date,
  timeZone: string | null | undefined
): Promise<BranchLicenceCount> {
  const [activeBranches, branchesWithProfile] = await Promise.all([
    db.pharmacyBranch.findMany({ where: { organizationId, active: true }, select: { id: true } }),
    db.branchRegulatoryProfile.findMany({
      where: {
        organizationId,
        branch: { active: true },
        ...regulatoryProfileInForceWhere(at, timeZone),
      },
      select: { branchId: true },
      distinct: ['branchId'],
    }),
  ]);
  const withProfile = new Set(branchesWithProfile.map((profile) => profile.branchId));
  let operating = 0;
  for (const { id } of activeBranches) {
    if (
      withProfile.has(id) &&
      (await storedBranchMayOperateQuietly(db, organizationId, id, {
        name: 'ONBOARDING_READINESS',
        at,
        timeZone,
        requiresQualifiedPerson: true,
      }))
    ) {
      operating += 1;
    }
  }
  return { operating, total: activeBranches.length };
}

async function medicineCatalogReady(
  db: PrismaClient,
  organizationId: string,
  at: Date
): Promise<boolean> {
  // MED-05: without a reviewed, published, saleable medicine, pack evidence
  // cannot satisfy this gate and does not need to be queried.
  const publishedEntryCount = await db.medicinePublicationEntry.count({
    where: {
      organizationId,
      batch: { status: 'PUBLISHED' },
      assertion: {
        status: { in: ['ACCEPTED', 'CORRECTED'] },
        reviewer: { not: null },
        medicine: { saleable: true },
      },
    },
  });
  if (publishedEntryCount === 0) return false;

  // DEV-18: opening stock is scanned, so publication alone is insufficient;
  // an effective pack of a saleable medicine must also carry a barcode.
  const barcodedPackCount = await db.packLevel.count({
    where: {
      organizationId,
      effectiveFrom: { lte: at },
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }],
      barcodes: { some: { organizationId } },
      presentation: { medicine: { saleable: true } },
    },
  });
  return barcodedPackCount > 0;
}

/**
 * The licences gate reuses PLAT-02's fail-closed primitive rather than
 * reimplementing the licence and qualified-person rules, which would be free to
 * drift from the guard that actually blocks dispensing.
 *
 * That primitive audits every denial, so a readiness evaluation on a branch that
 * may not operate writes an audit row. That is deliberate — the alternative is a
 * second, divergent copy of the rules — but it does mean a caller that polls
 * readiness will produce audit volume; the recorded action is
 * `ONBOARDING_READINESS`, so those entries stay distinguishable from a real
 * refused operation.
 */
async function branchMayOperate(
  db: PrismaClient,
  organizationId: string,
  branchId: string,
  at: Date,
  timeZone: string | null | undefined
): Promise<boolean> {
  try {
    await assertStoredBranchMayOperate(db, organizationId, branchId, {
      name: 'ONBOARDING_READINESS',
      at,
      timeZone,
      requiresQualifiedPerson: true,
    });
    return true;
  } catch (error) {
    if (error instanceof BranchOperationDeniedError) return false;
    throw error;
  }
}

/**
 * Tenant connections only. `evaluatePharmacyReadiness` answers the
 * commercial-package gate by reading the assigned package's own vertical. `platform_packages` is FORCE row-level
 * security and carries no tenant policy, so under a *tenant* connection that
 * read returns nothing and the gate is reported outstanding — while
 * `assertActivationReady`, which runs on the platform connection, sees it
 * satisfied and activates. The tenant surface would then be telling the operator
 * to fix something that is not broken, and naming a step activation does not
 * hold against them.
 *
 * The two facts a tenant CAN see are sufficient to settle it: the organization's
 * own vertical, and that a package is assigned. A package of another vertical
 * can never be assigned to this organization — `assertPackageCompatibleWithVertical`
 * refuses that pairing at creation and at every package change — so a pharmacy
 * organization with a package has a pharmacy package.
 *
 * This only ever moves the tenant surface *towards* the platform's own verdict;
 * it can never report ready where activation would refuse, because activation
 * re-evaluates on the connection that can see the package.
 */
export function reconcileTenantPackageGate(
  readiness: PharmacyReadiness,
  organization: { vertical: string | null; packageId: string | null } | null
): PharmacyReadiness {
  const packageAssigned = Boolean(organization?.packageId) && organization?.vertical === 'PHARMACY';
  const gate = readiness.gates.find((candidate) => candidate.gate === 'COMMERCIAL_PACKAGE');
  if (!packageAssigned || !gate || gate.status === 'PASSED') return readiness;

  const gates = readiness.gates.map((candidate) =>
    candidate.gate === 'COMMERCIAL_PACKAGE'
      ? { ...candidate, status: 'PASSED' as const, downgradeReason: null }
      : candidate
  );
  const blocking = gates
    .filter((candidate) => candidate.p0 && candidate.status !== 'PASSED')
    .map((candidate) => candidate.gate);
  return { ...readiness, gates, blocking, ready: blocking.length === 0 };
}

/**
 * DEV-905: where this pharmacy stands with DevFathom approval, read on a tenant
 * connection for the owner's dashboard and the counter's ready-to-sell check.
 *
 * Approval itself is only ever a super admin's manual platform command, which makes the
 * pharmacy ACTIVE. This reader authorizes nothing: it
 * reads the organization's lifecycle state and, only while it is ONBOARDING, the same
 * onboarding readiness the onboarding page shows, so it can say "waiting for approval"
 * or name the steps still open.
 */
export async function readPharmacyApprovalStatus(
  db: PrismaClient,
  organizationId: string,
  at: Date = new Date()
): Promise<PharmacyApprovalStatus | null> {
  const organization = await db.organization.findFirst({
    where: { id: organizationId },
    select: {
      status: true,
      vertical: true,
      packageId: true,
      platformApprovedAt: true,
    },
  });
  if (!organization) return null;
  if (organization.status !== 'ONBOARDING') {
    // Only the super admin's approval fact dates an approval. A pharmacy whose approval
    // was withdrawn stays ACTIVE, and its activation time must not keep announcing it as
    // approved while the restored gates refuse its sales.
    return pharmacyApprovalStatus({
      status: organization.status,
      activatedAt: organization.platformApprovedAt,
    });
  }
  const readiness = reconcileTenantPackageGate(
    await evaluatePharmacyReadiness(db, organizationId, at),
    organization
  );
  return pharmacyApprovalStatus({
    status: organization.status,
    readiness: {
      ready: readiness.ready,
      openSteps: readiness.blocking.map((gate) => pharmacyOnboardingStep(gate).label),
    },
  });
}
