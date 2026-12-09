/**
 * DEV-860: why a counter cannot start a sale, in words that name what is missing.
 *
 * The server refuses a new bill (`pharmacySales.create`) or a line (`addLine`) with a
 * reason code: a regulatory gate denial (`BranchOperationDenialReason`), the caller's
 * own missing branch assignment, or a closed drawer. The ready-to-sell check on the
 * counter (`pharmacySales.saleReadiness`) reports the same codes before the first scan.
 * This module only maps those codes to text and to the setup page that clears them;
 * every check stays on the server.
 *
 * Pure and database-free, so the counter and its tests share one mapping.
 */

import {
  PHARMACY_AWAITING_APPROVAL_MESSAGE,
  PHARMACY_ONBOARDING_HREF,
  pharmacyOnboardingOpenMessage,
  type PharmacyApprovalStatus,
} from './approval-status';
import type { BranchOperationDenialReason } from './regulatory';

/** A refusal the operator's own account causes: they are not assigned to the branch. */
export const BRANCH_NOT_ASSIGNED = 'BRANCH_NOT_ASSIGNED';

/** Ready-to-sell only: no second pharmacist holds an active staff PIN to countersign. */
export const NO_INDEPENDENT_PHARMACIST = 'NO_INDEPENDENT_PHARMACIST';

export type CounterSetupReason =
  | BranchOperationDenialReason
  | typeof BRANCH_NOT_ASSIGNED
  | typeof NO_INDEPENDENT_PHARMACIST
  | 'DRAWER_NOT_OPEN';

/**
 * The refusals that are about the branch itself being cleared to trade (its licence,
 * profile, rules, cover or active state), not the workspace, the caller or the drawer.
 * The counter opens its list with the shared "this branch cannot sell" sentence for these.
 */
const BRANCH_STANDING_REASONS: ReadonlySet<CounterSetupReason> = new Set([
  'PROFILE_MISSING',
  'BRANCH_INACTIVE',
  'PROFILE_PREMISES_MISMATCH',
  'RULE_SET_UNCONFIRMED',
  'LICENCE_INVALID',
  'QUALIFIED_PERSON_COVERAGE_MISSING',
]);

export function isBranchStandingReason(reason: CounterSetupReason): boolean {
  return BRANCH_STANDING_REASONS.has(reason);
}

type SetupGuidance = {
  /** What is missing, in one sentence. */
  message: string;
  /** Where an owner or administrator clears it, when a page exists for it. */
  fix: ((branchId: string) => { href: string; label: string }) | null;
  /** The next step for an owner or administrator when no page clears it. */
  fixerNote?: string;
  /** The operator clears it on the counter itself (the drawer), so nobody else is asked. */
  selfService?: true;
  /** Cleared on the regulatory screen, which only the owner can open. */
  regulatory?: true;
};

const regulatoryFix = (label: string) => (branchId: string) => ({
  href: `/pharmacy/regulatory?branch=${encodeURIComponent(branchId)}`,
  label,
});

export const COUNTER_SETUP_GUIDANCE: Record<CounterSetupReason, SetupGuidance> = {
  ORGANIZATION_NOT_ACTIVE: {
    message: 'This workspace is not active, so the counter cannot sell.',
    fix: null,
    fixerNote: 'Contact DevFathom support to reactivate the workspace.',
  },
  PROFILE_MISSING: {
    message: 'This branch has no regulatory profile in force, so it cannot sell yet.',
    fix: regulatoryFix('Add the branch regulatory profile'),
    regulatory: true,
  },
  BRANCH_INACTIVE: {
    message: 'This branch is not active, so it cannot sell.',
    fix: () => ({ href: '/organization', label: 'Open organization administration' }),
  },
  PROFILE_PREMISES_MISMATCH: {
    message:
      'The branch regulatory profile names a different province or address from this branch.',
    fix: regulatoryFix('Correct the branch regulatory profile'),
    regulatory: true,
  },
  RULE_SET_UNCONFIRMED: {
    message:
      'The province rules for this branch are still provisional, so sales stay blocked until they are confirmed.',
    fix: null,
    regulatory: true,
    fixerNote: 'Contact DevFathom support to confirm the province rules.',
  },
  LICENCE_INVALID: {
    message:
      'This branch has no valid licence on file: the licence category, its evidence document or its dates are missing or out of date.',
    fix: regulatoryFix('Update the branch licence'),
    regulatory: true,
  },
  QUALIFIED_PERSON_COVERAGE_MISSING: {
    message:
      'This branch has no qualified pharmacist cover in date: the registration, the duty roster or the cover dates are missing.',
    fix: regulatoryFix('Update the qualified pharmacist cover'),
    regulatory: true,
  },
  SCHEDULE_NOT_PERMITTED: {
    message: 'The branch licence does not permit selling medicines of this schedule.',
    fix: regulatoryFix('Review the permitted schedules'),
    regulatory: true,
  },
  PHARMACIST_NOT_PRESENT: {
    message:
      'No pharmacist is on duty under this branch’s presence hours, so prescription, restricted and controlled medicines cannot be sold now.',
    fix: regulatoryFix('Review the pharmacist presence hours'),
    regulatory: true,
  },
  BRANCH_NOT_ASSIGNED: {
    message: 'You are not assigned to this branch, so you cannot sell here.',
    fix: () => ({ href: '/pharmacy/settings/branches', label: 'Open branch assignments' }),
  },
  NO_INDEPENDENT_PHARMACIST: {
    message:
      'No second pharmacist has an active staff PIN, so controlled medicines cannot be countersigned.',
    fix: null,
    fixerNote: 'Give another pharmacist an active staff PIN.',
  },
  DRAWER_NOT_OPEN: {
    message: 'The cash drawer on this counter is not open. Open it before the first bill.',
    fix: null,
    selfService: true,
  },
};

/** Shown to an operator who cannot clear a setup gap themselves. */
export const ASK_OWNER_OR_MANAGER = 'Ask your owner or manager to set this up.';

/**
 * Shown to an operator who cannot clear a licence or rules gap. The regulatory
 * screen is the owner's alone, so a manager is not sent to someone who cannot open it.
 */
export const ASK_THE_OWNER = 'Ask the owner to set this up.';

/** The branch's province rules are provisional, so no licence record can bring it into force yet. */
export const PROFILE_WAITS_FOR_DEVFATHOM =
  'DevFathom must confirm this province’s rules first. The owner can record the licence once they are confirmed.';

/**
 * Shown before any branch loads, when the server says the caller is assigned to no
 * active branch (`counterBranches.setupReason`). It names only the caller's own standing.
 */
export const COUNTER_NO_ASSIGNED_BRANCH_MESSAGE =
  'You are not assigned to an active branch, so this counter cannot sell.';

export function isCounterSetupReason(value: unknown): value is CounterSetupReason {
  return typeof value === 'string' && Object.hasOwn(COUNTER_SETUP_GUIDANCE, value);
}

/**
 * The reason code a thrown counter failure carries, when it is a setup gap: the
 * refusal's declared `data.reason` (a missing branch assignment keeps its wording and
 * names its reason there), else a code raised as the message (a regulatory denial).
 */
export function counterSetupReason(error: unknown): CounterSetupReason | null {
  if (!(error instanceof Error)) return null;
  const data = (error as { data?: unknown }).data;
  const declared =
    typeof data === 'object' && data !== null ? (data as { reason?: unknown }).reason : undefined;
  if (isCounterSetupReason(declared)) return declared;
  return isCounterSetupReason(error.message) ? error.message : null;
}

export type CounterSetupAdvice = {
  reason: CounterSetupReason;
  message: string;
  /** Next step for whoever is reading: a fix the owner can make, or whom to ask. */
  nextStep: string | null;
  link: { href: string; label: string } | null;
};

/**
 * The plain message for one setup gap. Owners and administrators (`canFixSetup`) get
 * the link to the page that clears it; everyone else is told to ask their owner or
 * manager. A gap the operator clears on the counter (the drawer) asks nobody.
 */
export function counterSetupAdvice(
  reason: CounterSetupReason,
  options: {
    canFixSetup: boolean;
    branchId: string;
    /** DEV-905: the server's approval answer, read when the workspace is not active. */
    approval?: PharmacyApprovalStatus | null;
    /** The province's rule set for this branch is still provisional (read it before choosing the link). */
    ruleSetProvisional?: boolean;
  }
): CounterSetupAdvice {
  if (reason === 'ORGANIZATION_NOT_ACTIVE' && options.approval) {
    const waiting = approvalAdvice(options.approval, options.canFixSetup);
    if (waiting) return waiting;
  }
  const guidance = COUNTER_SETUP_GUIDANCE[reason];
  if (guidance.selfService) {
    return { reason, message: guidance.message, nextStep: null, link: null };
  }
  // A missing profile on a province whose rules are provisional cannot be fixed
  // by recording one: DevFathom confirms the rules first, so no link is offered.
  if (reason === 'PROFILE_MISSING' && options.ruleSetProvisional) {
    return { reason, message: guidance.message, nextStep: PROFILE_WAITS_FOR_DEVFATHOM, link: null };
  }
  if (!options.canFixSetup) {
    return {
      reason,
      message: guidance.message,
      nextStep: guidance.regulatory ? ASK_THE_OWNER : ASK_OWNER_OR_MANAGER,
      link: null,
    };
  }
  const link = guidance.fix?.(options.branchId) ?? null;
  return { reason, message: guidance.message, nextStep: guidance.fixerNote ?? null, link };
}

/** Shown under the waiting message: approval is DevFathom's step, so nobody here acts. */
export const AWAITING_APPROVAL_NEXT_STEP =
  'Nothing is needed from you. Select Check again once DevFathom has approved the pharmacy.';

/**
 * DEV-905: a pharmacy still in onboarding is "not active" too, but "contact support to
 * reactivate" is wrong for it. It is either waiting for DevFathom approval, or it has
 * onboarding steps open, which the owner finishes on the onboarding page.
 */
function approvalAdvice(
  approval: PharmacyApprovalStatus,
  canFixSetup: boolean
): CounterSetupAdvice | null {
  if (approval.state === 'AWAITING_APPROVAL') {
    return {
      reason: 'ORGANIZATION_NOT_ACTIVE',
      message: PHARMACY_AWAITING_APPROVAL_MESSAGE,
      nextStep: AWAITING_APPROVAL_NEXT_STEP,
      link: null,
    };
  }
  if (approval.state === 'ONBOARDING_OPEN') {
    return {
      reason: 'ORGANIZATION_NOT_ACTIVE',
      message: pharmacyOnboardingOpenMessage(approval.openSteps),
      nextStep: canFixSetup ? null : ASK_OWNER_OR_MANAGER,
      link: canFixSetup
        ? { href: PHARMACY_ONBOARDING_HREF, label: 'Finish the onboarding steps' }
        : null,
    };
  }
  return null;
}
