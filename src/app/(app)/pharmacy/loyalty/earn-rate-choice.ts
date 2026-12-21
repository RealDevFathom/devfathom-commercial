import { LOYALTY_POINT_VALUE_MINOR, type LoyaltyEarnRule } from '@/lib/commerce/loyalty-arithmetic';

/** P35: the earning-rate form's starting choice, as the saved programme states it. */
export type SavedEarnChoice = {
  option: string;
  percent?: string;
  stepPoints?: string;
  stepRupees?: string;
};

/** A percentage rule as basis points of spend at its own redemption value, if exact. */
function percentBasisPoints(rule: LoyaltyEarnRule) {
  const pointValue = rule.redemptionValueMinor ?? LOYALTY_POINT_VALUE_MINOR;
  const scaled = rule.earnPoints * 10_000 * pointValue;
  return scaled % rule.perSpendMinor === 0 ? scaled / rule.perSpendMinor : null;
}

/**
 * P35: maps the saved earning rule back to the form's choice, so a save that changes another
 * setting resends the rate in force instead of the first preset. A rule that matches a preset
 * selects it; any other rule selects the matching custom option with its values filled in.
 * Undefined when nothing is saved yet.
 */
export function savedEarnChoice(
  rule: LoyaltyEarnRule | null | undefined,
  presets: readonly { id: string; rule: LoyaltyEarnRule }[]
): SavedEarnChoice | undefined {
  if (!rule) return undefined;
  if (rule.earnMode === 'PERCENT_OF_SPEND') {
    const basisPoints = percentBasisPoints(rule);
    const preset = presets.find(
      (option) =>
        option.rule.earnMode === 'PERCENT_OF_SPEND' &&
        basisPoints !== null &&
        percentBasisPoints(option.rule) === basisPoints
    );
    if (preset) return { option: preset.id };
    // Percentages are saved with at most two decimals; an inexact legacy rule is shown rounded.
    const percent =
      basisPoints !== null
        ? String(basisPoints / 100)
        : String(
            Number(
              (
                (rule.earnPoints * (rule.redemptionValueMinor ?? LOYALTY_POINT_VALUE_MINOR) * 100) /
                rule.perSpendMinor
              ).toFixed(2)
            )
          );
    return { option: 'custom-percent', percent };
  }
  const preset = presets.find(
    (option) =>
      option.rule.earnMode === 'POINTS_PER_SPEND_STEP' &&
      option.rule.earnPoints === rule.earnPoints &&
      option.rule.perSpendMinor === rule.perSpendMinor
  );
  if (preset) return { option: preset.id };
  return {
    option: 'custom-step',
    stepPoints: String(rule.earnPoints),
    stepRupees: String(rule.perSpendMinor / 100),
  };
}
