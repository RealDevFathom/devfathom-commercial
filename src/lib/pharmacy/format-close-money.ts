export function formatCloseMoney(minor: number, currency = 'PKR') {
  if (!Number.isSafeInteger(minor)) {
    throw new RangeError('Shift handover amounts must be safe integers in minor units.');
  }
  const magnitude = BigInt(Math.abs(minor));
  const whole = magnitude / BigInt(100);
  const fraction = (magnitude % BigInt(100)).toString().padStart(2, '0');
  return `${minor < 0 ? '-' : ''}${currency} ${whole}.${fraction}`;
}
