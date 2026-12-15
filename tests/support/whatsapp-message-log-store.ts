type LogRow = Record<string, unknown> & { id: string };

type AuthorityUpdate = {
  where: {
    id?: string;
    organizationId?: string;
    direction?: string;
    dedupeKey?: string;
    OR: Array<{ status: string; error: string | { in: string[] } }>;
  };
  data: Record<string, unknown>;
};

/**
 * Models the one conditional UPDATE that takes send authority for a log row: every row that
 * matches the identity and one of the OR conditions is changed, and the count is returned. It
 * runs the real condition against the stored rows rather than returning a canned answer.
 */
export function applySendAuthorityUpdate(rows: LogRow[], { where, data }: AuthorityUpdate) {
  const { OR, ...identity } = where;
  const matches = rows.filter(
    (row) =>
      Object.entries(identity).every(([key, value]) => value === undefined || row[key] === value) &&
      OR.some(
        (condition) =>
          row.status === condition.status &&
          (typeof condition.error === 'string'
            ? row.error === condition.error
            : condition.error.in.includes(row.error as string))
      )
  );
  for (const row of matches) Object.assign(row, data);
  return { count: matches.length };
}
