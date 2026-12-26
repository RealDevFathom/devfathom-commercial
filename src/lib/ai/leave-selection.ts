import { z } from 'zod';
import type { AssistantHelpers } from './context';

type LeaveDates = { startDate?: string | null; endDate?: string | null };

export function invalidLeaveDates({ startDate, endDate }: LeaveDates) {
  if ([startDate, endDate].some((date) => date != null && !z.iso.date().safeParse(date).success))
    return 'Provide valid start and end dates (YYYY-MM-DD).';
  if (startDate && endDate && endDate < startDate)
    return 'The end date cannot be before the start date.';
}

/** Use exactly the same criteria for the approval preview and the write. */
export async function selectPendingLeave(
  h: AssistantHelpers,
  userId: string,
  selection: LeaveDates & { requestId?: string | null }
) {
  const invalid = invalidLeaveDates(selection);
  if (invalid) return { error: invalid };
  const { requestId, startDate, endDate } = selection;
  const pending = await h.db.leaveRequest.findMany({
    where: {
      userId,
      status: 'PENDING',
      ...(requestId && { id: requestId }),
      ...(startDate && { startDate: new Date(startDate) }),
      ...(endDate && { endDate: new Date(endDate) }),
    },
    orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
    select: { id: true, type: true, startDate: true, endDate: true, updatedAt: true },
  });
  if (!pending.length) return { error: 'No matching pending leave request.' };
  const options = pending.map((row) => ({
    id: row.id,
    updatedAt: row.updatedAt,
    name: `${row.type} ${row.startDate.toISOString().slice(0, 10)} – ${row.endDate.toISOString().slice(0, 10)}`,
  }));
  if (options.length > 1)
    return {
      needsClarification:
        'Choose one pending request: ' + options.map((o) => `${o.name} (${o.id})`).join(', '),
    };
  return { request: options[0] };
}
