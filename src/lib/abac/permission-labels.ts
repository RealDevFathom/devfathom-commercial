/**
 * Plain names for permissions shown to owners in the role editor. A permission without an
 * entry is shown by its action name. Labels are display text only and never grant anything.
 */
export const PERMISSION_LABELS: Readonly<Record<string, string>> = {
  'camera:playback': 'Watch camera recordings at audited moments',
  // DEV-66: a counter discount, up to the owner's maximum, without a manager's PIN.
  'pharmacy:discount': 'Give discounts without manager approval',
  // DEV-958: closing one cash shift, apart from closing the day.
  'pharmacy:shift-close': 'Close a cash shift',
  // OW1: work at every branch, given only by the owner.
  'pharmacy:all-branches': 'Work at every branch',
};

/** One plain sentence on what a permission lets a person do, shown beside its name. */
export const PERMISSION_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'pharmacy:shift-close':
    'Count the cash and close a shift at a branch that closes cash every shift. Closing the whole day is a separate permission.',
};

/** "Give discounts without manager approval (pharmacy:discount)", or the action itself. */
export function permissionDisplayName(capability: string): string {
  const label = PERMISSION_LABELS[capability];
  return label ? `${label} (${capability})` : capability;
}
