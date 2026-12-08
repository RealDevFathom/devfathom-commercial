/**
 * OW1/OW2: the all-branches capability. Where a person may work is answered in one place only:
 * `branchReach` in `branch-admission.ts`. Only the owner (`hasAllCapabilityAccess`) works at
 * every branch of their own accord; anyone else reaches every branch only through a personal
 * exact grant of this capability (a role's grant is ignored, a DENY on the person or their role
 * defeats it), and otherwise only their assigned active branches.
 */
export const ALL_BRANCHES_ACTION = 'pharmacy:all-branches';
