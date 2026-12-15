/**
 * "1 BOX = 10 STRIPs = 100 units". Each step's count is read from the sizes
 * `basePackUnitsDownChain` gave it, never re-multiplied from stored values.
 */
export function packConversionLabel(
  level: string,
  chain: readonly { level: string; canonicalUnitsPerPack: number }[],
  units: number
) {
  if (units === 1) return '1 unit';
  if (chain.length <= 1) return `1 ${level} = ${units} units`;
  const steps = chain.slice(1).map((step) => {
    const count = units / step.canonicalUnitsPerPack;
    return `${count} ${step.level}${count === 1 ? '' : 's'}`;
  });
  return `1 ${level} = ${steps.join(' = ')} = ${units} units`;
}
