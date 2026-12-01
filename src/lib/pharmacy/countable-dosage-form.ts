/**
 * DEV-1041: which dosage forms count in loose units that a counter may sell by
 * opening a sealed pack. Pure and dependency-free so the counter console (unit
 * nouns and defaults) and the stock ledger (auto-opening a pack on a loose sale)
 * share one rule instead of drifting apart.
 *
 * A form word only counts as a whole word, so "TAB.", "Caps" or "film-coated
 * tablet" are countable while "tabletlike", "microcapsule" or "capillary" are
 * not. A word character is any letter, digit or underscore.
 */
// No lookbehind: older Safari counter browsers reject it when the module loads.
const word = (pattern: string) =>
  new RegExp(`(?:^|[^\\p{L}\\p{N}_])(?:${pattern})(?![\\p{L}\\p{N}_])`, 'iu');

const TABLET_FORM = word('tablets?|tabs?|caplets?');
const CAPSULE_FORM = word('capsules?|caps?');

export type CountableDosageForm = 'tablet' | 'capsule';

/** The loose unit a countable dosage form sells in, or null when it is not countable. */
export function countableDosageForm(
  dosageForm: string | null | undefined
): CountableDosageForm | null {
  if (!dosageForm) return null;
  if (TABLET_FORM.test(dosageForm)) return 'tablet';
  if (CAPSULE_FORM.test(dosageForm)) return 'capsule';
  return null;
}
