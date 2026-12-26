import { createHash } from 'node:crypto';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/page-header';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { SelectField } from '@/components/ui/select-field';
import { StatusPill } from '@/components/ui/status-pill';
import { lookupUniversityRecords, officePageSize, queues } from '@/lib/university/lookup';
import { rowSelection } from '@/lib/university/register';
import { isDesignatedReviewer } from '@/lib/university/evidence';
import {
  bindOfficeScope,
  canPerformOfficeAction,
  canAccessOffice,
  UniversityAccessError,
  withUniversityStaff,
} from '@/lib/university/access';
import { universityOffices } from '@/lib/university/offices';
import { OperationForm } from './operation-form';
import { CohortFile } from './cohort-file';
import {
  columnLabel,
  displayValue,
  fieldValue,
  numericValue,
  visibleColumn,
} from '@/lib/university/presentation';

type Row = Record<string, unknown>;
function recordKey(office: string, row: Row) {
  const fields = rowSelection(office, row);
  return Object.keys(fields).length
    ? createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 24)
    : '';
}
function cell(row: Row, key: string) {
  const value = fieldValue(key, row[key]);
  return key === 'status' && value !== '—' ? <StatusPill status={value} /> : value;
}

export default async function OfficePage({
  params,
  searchParams,
}: {
  params: Promise<{ office: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { office: key } = await params,
    office = universityOffices.get(key);
  if (!office) notFound();
  const input = await searchParams;
  const param = (k: string) => {
    const v = input[k];
    return typeof v === 'string' ? v.trim().slice(0, 120) : '';
  };
  const q = param('q'),
    task = param('task'),
    page = Math.max(1, Math.min(100000, Number.parseInt(param('page'), 10) || 1));
  const options = queues[key] ?? [],
    queue = options.includes(param('queue')) ? param('queue') : '';
  const useLookup = !!options.length && (!!queue || q.length >= 2);
  const base = '/university/' + key;
  const href = (changes: Record<string, string>) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries({ q, queue, page: String(page), ...changes }))
      if (v) params.set(k, v);
    return base + '?' + params;
  };
  const { rows, actions, reviewer } = await withUniversityStaff(async (ctx) => {
    if (!canAccessOffice(ctx, office)) throw new UniversityAccessError();
    await bindOfficeScope(ctx, office);
    const records = useLookup
      ? await lookupUniversityRecords(ctx, key, q, queue, page)
      : await office.read(ctx);
    return {
      rows: records,
      actions: office.actions.filter((a) => canPerformOfficeAction(ctx, office, a)),
      reviewer: key === 'admissions' && (await isDesignatedReviewer(ctx)),
    };
  }).catch((error) => {
    if (error instanceof UniversityAccessError) notFound();
    throw error;
  });
  const discriminator = key === 'finance' ? 'category' : 'record';
  const matches =
    useLookup || !q
      ? rows
      : rows.filter((row) =>
          Object.keys(row).some(
            (k) => visibleColumn(k) && fieldValue(k, row[k]).toLowerCase().includes(q.toLowerCase())
          )
        );
  const start = useLookup ? 0 : (page - 1) * officePageSize;
  const displayed = matches.slice(start, start + officePageSize);
  const groups = new Map<string, Row[]>();
  for (const row of displayed) {
    const group = String(row[discriminator] ?? '');
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(row);
  }
  const selected =
    param('selected') && displayed.find((r) => recordKey(key, r) === param('selected'));
  const selection = selected ? rowSelection(key, selected) : undefined;
  const choices = selection
    ? actions.filter((a) =>
        a.fields.some((f) => selection[f.name] && !['issue-challan', 'receipt'].includes(a.key))
      )
    : actions;
  const stale = !!param('selected') && !selected;
  // Keep the action mounted across revalidation, even if a completed item left its queue.
  const active = choices.find((a) => a.key === task && !a.unavailableReason);
  return (
    <div className="grid min-w-0 gap-5">
      <PageHeader
        eyebrow={<Link href="/university">University offices</Link>}
        heading={office.title}
        description={office.description}
        actions={
          <>
            {reviewer && (
              <Link className="underline underline-offset-4" href={base + '/documents'}>
                Review application documents
              </Link>
            )}
            {key === 'academics' && (
              <Link className="underline underline-offset-4" href={base + '/sections'}>
                Teaching workspace
              </Link>
            )}
            {!!actions.length && (
              <Link
                className="inline-flex min-h-11 items-center rounded-control bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary-hover"
                href="#operations"
              >
                Choose an action
              </Link>
            )}
          </>
        }
      />
      {key === 'imports' && <CohortFile operations={actions.map((a) => a.key)} />}
      {key === 'admissions' && !reviewer && (
        <p className="text-sm text-text-muted">
          Identity evidence is restricted to reviewers designated in Faculties and staff access.
        </p>
      )}
      <SectionCard title={useLookup ? 'Matching records' : 'Recent records'} className="min-w-0">
        <form className="mb-4 flex flex-wrap items-end gap-3" method="get">
          <label className="grid min-w-0 gap-1 text-sm font-medium">
            {options.length ? 'Search by name or reference' : 'Filter recent records'}
            <Input
              name="q"
              type="search"
              minLength={options.length ? 2 : 1}
              maxLength={120}
              defaultValue={q}
            />
          </label>
          {!!options.length && (
            <label className="grid gap-1 text-sm font-medium">
              Queue
              <SelectField name="queue" defaultValue={queue}>
                <option value="">All records</option>
                {options.map((o) => (
                  <option key={o} value={o}>
                    {displayValue(o)}
                  </option>
                ))}
              </SelectField>
            </label>
          )}
          <Button type="submit" variant="outline" className="min-h-11">
            Search
          </Button>
          {(q || queue || page > 1 || selected) && (
            <Link href={base} className="py-3 text-sm underline">
              Clear
            </Link>
          )}
        </form>
        {displayed.length ? (
          <div className="grid min-w-0 gap-5">
            <p className="text-xs text-text-muted md:hidden">
              Scroll wide tables sideways to see more columns and actions.
            </p>
            {[...groups].map(([title, records]) => {
              const columns = [...new Set(records.flatMap(Object.keys))].filter(
                (k) =>
                  visibleColumn(k) &&
                  (!title || k !== discriminator) &&
                  records.some((r) => fieldValue(k, r[k]) !== '—')
              );
              const numbers = columns.filter((k) =>
                records.filter((r) => r[k] != null).every((r) => numericValue(r[k]))
              );
              return (
                <div
                  key={title}
                  role="region"
                  tabIndex={0}
                  aria-label={title || office.title}
                  className="min-w-0 overflow-x-auto focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <table className="w-full text-left text-sm">
                    {title && (
                      <caption className="mb-2 text-left font-semibold">
                        {displayValue(title)}
                      </caption>
                    )}
                    <thead>
                      <tr>
                        {columns.map((k) => (
                          <th
                            key={k}
                            scope="col"
                            className={
                              'eyebrow px-2 py-2 ' + (numbers.includes(k) ? 'text-right' : '')
                            }
                          >
                            {columnLabel(k)}
                          </th>
                        ))}
                        <th scope="col" className="eyebrow text-right">
                          Details
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {records.map((row, i) => {
                        const id = recordKey(key, row);
                        return (
                          <tr
                            key={i}
                            className="border-t border-border-subtle hover:bg-surface-sunken"
                          >
                            {columns.map((k) => (
                              <td
                                key={k}
                                className={
                                  'max-w-xs break-words px-2 py-3 ' +
                                  (numbers.includes(k) ? 'text-right tabular-nums' : '')
                                }
                              >
                                {cell(row, k)}
                              </td>
                            ))}
                            <td className="text-right">
                              {id ? (
                                <Link
                                  className="inline-flex min-h-11 items-center underline"
                                  href={href({ selected: id }) + '#operations'}
                                >
                                  Open
                                </Link>
                              ) : (
                                <details className="min-w-24">
                                  <summary className="cursor-pointer py-3 underline">View</summary>
                                  <dl className="text-left">
                                    {columns.map((k) => (
                                      <div key={k} className="py-1">
                                        <dt className="eyebrow">{columnLabel(k)}</dt>
                                        <dd>{cell(row, k)}</dd>
                                      </div>
                                    ))}
                                  </dl>
                                </details>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-text-muted">
            {q || queue
              ? 'No matching records. Clear the filters to return to the register.'
              : 'No records on this page. Choose an action below to get started.'}
          </p>
        )}
        <nav className="mt-4 flex items-center gap-4 text-sm" aria-label="Record pages">
          {page > 1 && (
            <Link className="py-3 underline" href={href({ page: String(page - 1) })}>
              Previous
            </Link>
          )}
          <span>Page {page}</span>
          {matches.length > start + officePageSize && (
            <Link className="py-3 underline" href={href({ page: String(page + 1) })}>
              Next
            </Link>
          )}
        </nav>
      </SectionCard>
      {stale && !active && (
        <p role="status">
          The selected record changed or moved. Select it again before taking action.
        </p>
      )}
      {!!actions.length && (
        <SectionCard id="operations" title={selected ? 'Record actions' : 'Operations'}>
          {selected && (
            <>
              <dl className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {Object.keys(selected)
                  .filter(visibleColumn)
                  .map((k) => (
                    <div key={k} className="min-w-0">
                      <dt className="eyebrow">{columnLabel(k)}</dt>
                      <dd className="break-words text-sm">{cell(selected, k)}</dd>
                    </div>
                  ))}
              </dl>
              <Link href={href({}) + '#operations'} className="text-sm underline">
                All operations
              </Link>
            </>
          )}
          <div className="mt-3 grid min-w-0 grid-cols-1 gap-3">
            {active ? (
              <>
                <Link
                  href={href({ selected: param('selected') }) + '#operations'}
                  className="text-sm underline"
                >
                  Back to actions
                </Link>
                <OperationForm
                  key={active.key + param('selected')}
                  officeKey={key}
                  actionKey={active.key}
                  label={active.label}
                  fields={active.fields}
                  confirmation={active.confirmation}
                  selection={selection}
                  stale={stale}
                  open
                />
              </>
            ) : (
              <div className="grid min-w-0 grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
                {choices.map((a) =>
                  a.unavailableReason ? (
                    <p className="p-3 text-sm text-text-muted" key={a.key}>
                      {a.unavailableReason}
                    </p>
                  ) : (
                    <Link
                      key={a.key}
                      prefetch={false}
                      className="flex min-h-11 items-center rounded-control border border-border-default px-3 py-2 text-sm font-medium hover:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-ring"
                      href={href({ task: a.key, selected: param('selected') }) + '#operations'}
                    >
                      {a.label}
                    </Link>
                  )
                )}
              </div>
            )}
            {!choices.length && <p className="text-sm">You have no actions for this record.</p>}
          </div>
        </SectionCard>
      )}
    </div>
  );
}
