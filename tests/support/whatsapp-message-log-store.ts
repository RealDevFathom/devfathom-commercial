type LogRow = Record<string, unknown> & { id: string };

type AuthorityUpdate = {
  where: {
    id?: string;
    organizationId?: string;
    direction?: string;
    dedupeKey?: string;
  } & (
    | { OR: Array<{ status: string; error: string | { in: string[] } }> }
    | { status: string; error: string; OR?: never }
  );
  data: Record<string, unknown>;
};

/**
 * Taking authority requires one of the allowed state pairs. Cancelling a reserved
 * attempt instead requires an exact status and error alongside the log identity.
 */
export function applySendAuthorityUpdate(rows: LogRow[], { where, data }: AuthorityUpdate) {
  const { OR, ...identity } = where;
  const matches = rows.filter(
    (row) =>
      Object.entries(identity).every(([key, value]) => value === undefined || row[key] === value) &&
      (OR === undefined ||
        OR.some(
          (condition) =>
            row.status === condition.status &&
            (typeof condition.error === 'string'
              ? row.error === condition.error
              : condition.error.in.includes(row.error as string))
        ))
  );
  for (const row of matches) Object.assign(row, data);
  return { count: matches.length };
}
