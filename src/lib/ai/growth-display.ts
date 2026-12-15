import { formatWorkspaceDateTime, workspaceTimezone } from '@/lib/timezone';

/** Stored values stay exact; money is shown in the currency's main unit (all are 2-decimal). */
export function growthValue(value: string, currency?: string) {
  // The schema permits 18 integer and four fractional digits. Avoid a Number round-trip.
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) return value;
  const [, sign, whole, decimal = ''] = match;
  const money = !!currency;
  const digits = whole.padStart(3, '0');
  const integer = money ? digits.slice(0, -2) : whole;
  const tail = decimal.replace(/0+$/, '');
  const fraction = money ? '.' + digits.slice(-2) + tail : tail ? '.' + tail : '';
  return (
    sign +
    (money ? currency + ' ' : '') +
    new Intl.NumberFormat('en-GB').format(BigInt(integer)) +
    fraction
  );
}

export function growthTime(value: Date | string, timeZone: string | undefined, urdu: boolean) {
  const zone = workspaceTimezone(timeZone);
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return urdu ? 'وقت معلوم نہیں' : 'unknown time';
  if (!urdu) return formatWorkspaceDateTime(value, zone);
  const day = new Intl.DateTimeFormat('ur-PK', {
    timeZone: zone,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(instant);
  // Keep the clock and offset together as one left-to-right run inside Urdu text.
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset',
  }).format(instant);
  return day + '، \u2066' + time + '\u2069';
}
