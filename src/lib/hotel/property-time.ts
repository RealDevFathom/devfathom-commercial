/**
 * The wall-clock offset of `timeZone` at `instant`, in minutes. `longOffset`
 * prints "GMT+05:00" / "GMT-03:30" / "GMT" for every zone Intl knows.
 */
function zoneOffsetMinutes(instant: Date, timeZone: string): number {
  const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(instant)
    .find((entry) => entry.type === 'timeZoneName')?.value;
  const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(part ?? '');
  if (!match) return 0;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

/**
 * A `datetime-local` value (`YYYY-MM-DDTHH:MM`) read as a wall-clock time in
 * the property's zone, returned as the instant it names. Two passes settle the
 * offset across a transition; a zone with none needs one.
 */
export function zonedInputToDate(value: string, timeZone: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour, minute] = match.map(Number) as number[];
  const wall = Date.UTC(year!, month! - 1, day!, hour!, minute!);
  let guess = wall - zoneOffsetMinutes(new Date(wall), timeZone) * 60_000;
  guess = wall - zoneOffsetMinutes(new Date(guess), timeZone) * 60_000;
  const date = new Date(guess);
  return Number.isFinite(date.getTime()) ? date : null;
}
