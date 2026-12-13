import { ReportDetails } from '@/components/pharmacy/report-details';
import { PHARMACY_COPY } from '@/lib/pharmacy/plain-language';
import type { Metadata } from 'next';
import { TRPCError } from '@trpc/server';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import {
  InvalidTrialBalanceError,
  projectTrialBalanceControl,
  type TrialBalanceControl,
} from '@/lib/pharmacy/accounts/trial-balance-control';
import { BranchSelect, loadBranchOptions, type BranchOption } from '../branch-picker';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { pharmacyFinanceRouter } from '@/server/routers/pharmacy-finance';
import { createTRPCContext } from '@/server/trpc';
import { financeAccountLabel } from '@/lib/finance/account-labels';
import { formatWorkspaceDate, formatWorkspaceDateTime, workspaceZoneLabel } from '@/lib/timezone';
import { pharmacyCalendarDayRange } from '@/lib/pharmacy/business-day';

export const metadata: Metadata = { title: 'Trial-balance control · Pharmacy accounts' };

type Query = { branch?: string | string[]; from?: string | string[]; to?: string | string[] };
type Controls = { branchId: string; from: string; to: string };
type State =
  | { kind: 'initial' }
  | { kind: 'invalid'; message: string }
  | { kind: 'denied' }
  | { kind: 'failure' }
  | {
      kind: 'loaded';
      controls: TrialBalanceControl;
      scope: { branchId: string };
      from: Date;
      to: Date;
      retrievedAt: Date;
    };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function day(value: string): Date | null {
  if (!DATE.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
    ? parsed
    : null;
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

function parseQuery(query: Query): { controls?: Controls; error?: string } {
  const values = [query.branch, query.from, query.to];
  if (values.every((value) => value === undefined)) return {};
  if (values.some((value) => typeof value !== 'string')) {
    return { error: 'Choose one branch and provide both dates.' };
  }
  const [branchValue, fromValue, toValue] = values as [string, string, string];
  const branchId = branchValue.trim();
  const from = day(fromValue);
  const to = day(toValue);
  if (!branchId || branchId.length > 128 || !from || !to) {
    return { error: 'Choose a valid branch and two valid dates.' };
  }
  const duration = to.getTime() - from.getTime();
  if (duration < 0 || duration >= 92 * 86_400_000) {
    return { error: 'Choose a date window of up to 92 days, with To on or after From.' };
  }
  return { controls: { branchId, from: fromValue, to: toValue } };
}

function minor(value: bigint): string {
  const negative = value < BigInt(0);
  const absolute = negative ? -value : value;
  return `${negative ? '-' : ''}${absolute / BigInt(100)}.${String(absolute % BigInt(100)).padStart(2, '0')}`;
}

function ControlForm({
  controls,
  timeZone,
  branches,
}: {
  controls?: Partial<Controls>;
  timeZone?: string | null;
  branches: BranchOption[];
}) {
  const zone = timeZone ? workspaceZoneLabel(timeZone) : 'workspace timezone';
  return (
    <SectionCard title="Report controls" titleLevel={2}>
      <form method="get" className="grid gap-4 md:grid-cols-4 md:items-end">
        <label className="grid gap-2 text-sm">
          Branch
          <BranchSelect
            branchId={controls?.branchId}
            branches={branches}
            describedBy="branch-help"
          />
        </label>
        <label className="grid gap-2 text-sm">
          From ({zone})
          <Input
            className="min-h-11"
            name="from"
            type="date"
            defaultValue={controls?.from}
            required
          />
        </label>
        <label className="grid gap-2 text-sm">
          To, inclusive ({zone})
          <Input className="min-h-11" name="to" type="date" defaultValue={controls?.to} required />
        </label>
        <Button type="submit" className="min-h-11">
          Read control
        </Button>
      </form>
      <p className="mt-3 text-sm text-text-muted">Up to 92 days.</p>
      <p id="branch-help" className="mt-3 text-sm text-text-muted">
        The branch selection narrows the request; it does not grant access to that branch.
      </p>
    </SectionCard>
  );
}

function Notice({ state }: { state: Exclude<State, { kind: 'loaded' }> }) {
  const content = {
    initial: [
      'Choose a report scope',
      'Select one branch and a date range in your workspace timezone. Both dates are included. No financial source has been read.',
    ],
    invalid: ['Report controls need attention', state.kind === 'invalid' ? state.message : ''],
    denied: [
      'Trial-balance control unavailable',
      'Your authenticated tenant, active branch, Pharmacy Reports licence and owner report permissions must all allow this read.',
    ],
    failure: [
      'Trial-balance source unavailable',
      'The posted-ledger source could not be read or returned an invalid response. No stale financial data is shown; retry the report.',
    ],
  }[state.kind];
  return (
    <SectionCard title={content[0]} titleLevel={2}>
      <p role={state.kind === 'initial' ? undefined : 'alert'} className="text-sm text-text-muted">
        {content[1]}
      </p>
    </SectionCard>
  );
}

function ControlRows({
  title,
  rowHeader,
  columns,
  rows,
}: {
  title: string;
  rowHeader: string;
  columns: string[];
  rows: { key: string; label: string; accountCode?: string; values: string[] }[];
}) {
  return (
    <>
      <h3 className="mt-6 font-semibold">{title}</h3>
      <ul className="mt-3 divide-y divide-border-subtle sm:hidden">
        {rows.map((row) => (
          <li key={row.key} className="py-3">
            <h4 title={row.accountCode} className="mb-2 text-sm font-semibold wrap-anywhere">
              {row.label}
            </h4>
            <dl className="space-y-1">
              {columns.map((label, index) => (
                <div key={label} className="grid grid-cols-2 gap-3">
                  <dt className="font-mono text-xs text-text-muted uppercase">{label}</dt>
                  <dd className="text-right font-mono text-sm wrap-anywhere tabular-nums">
                    {row.values[index]}
                  </dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ul>
      <div
        role="region"
        aria-label={`${title}, scrolling view`}
        tabIndex={0}
        className="hidden overflow-x-auto sm:block focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <table aria-label={title} className="mt-3 w-full min-w-max text-sm tabular-nums">
          <thead className="font-mono text-xs uppercase">
            <tr>
              {[rowHeader, ...columns].map((label) => (
                <th key={label} scope="col" className="p-3 text-right first:text-left">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key} className="border-t border-border-subtle">
                <th scope="row" className="p-3 text-left font-medium" title={row.accountCode}>
                  {row.label}
                </th>
                {columns.map((label, index) => (
                  <td key={label} className="p-3 text-right font-mono">
                    {row.values[index]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Results({
  state,
  timeZone,
}: {
  state: Extract<State, { kind: 'loaded' }>;
  timeZone?: string | null;
}) {
  const { controls } = state;
  const status = controls.empty
    ? PHARMACY_COPY.account.noTotals
    : controls.inconsistent
      ? PHARMACY_COPY.account.totalsMismatch
      : controls.allZero
        ? PHARMACY_COPY.account.allZero
        : PHARMACY_COPY.account.totalsChecked;
  return (
    <SectionCard title={status} titleLevel={2}>
      <ReportDetails>
        <p className="text-sm text-text-muted">
          Posted branch journal lines only; coverage and completeness remain unknown. Window{' '}
          {formatWorkspaceDate(state.from, timeZone)} to{' '}
          {formatWorkspaceDate(new Date(state.to.getTime() - 1), timeZone)} (inclusive). Source:
          posted accounts. Retrieved {formatWorkspaceDateTime(state.retrievedAt, timeZone)}.
        </p>
        <p className="mt-2 text-sm text-text-muted">
          A nonzero control may be legitimate for an interbranch scope. Zero is not evidence of
          completeness, statutory compliance, reconciliation or an adapter pass. Row and bridge
          differences are source-algebra consistency checks, not independent checks.
        </p>
      </ReportDetails>
      {controls.empty ? (
        <p className="mt-4 text-sm">
          No matching postings were returned; this does not prove zero activity.
        </p>
      ) : (
        <>
          <ControlRows
            title="Per-currency controls"
            rowHeader="Currency"
            columns={[
              'Opening debit',
              'Opening credit',
              'Opening difference',
              'Movement debit',
              'Movement credit',
              'Movement difference',
              'Closing debit',
              'Closing credit',
              'Closing difference',
              'Bridge difference',
            ]}
            rows={controls.currencies.map((control) => ({
              key: control.currency,
              label: control.currency,
              values: [
                control.openingDebit,
                control.openingCredit,
                control.openingDifference,
                control.movementDebit,
                control.movementCredit,
                control.movementDifference,
                control.closingDebit,
                control.closingCredit,
                control.closingDifference,
                control.bridgeDifference,
              ].map(minor),
            }))}
          />
          <ControlRows
            title="All account rows"
            rowHeader="Account"
            columns={[
              'Currency',
              'Opening',
              'Debit',
              'Credit',
              'Supplied closing',
              'Row difference',
            ]}
            rows={controls.rows.map((row) => ({
              key: `${row.accountCode.length}:${row.accountCode}${row.currency}`,
              label: financeAccountLabel(row.accountCode),
              accountCode: row.accountCode,
              values: [
                row.currency,
                ...[row.opening, row.debit, row.credit, row.closing, row.rowDifference].map(minor),
              ],
            }))}
          />
        </>
      )}
    </SectionCard>
  );
}

export default async function TrialBalanceControlPage({
  searchParams,
}: {
  searchParams: Promise<Query>;
}) {
  const query = await searchParams;
  const parsed = parseQuery(query);
  const formControls = {
    branchId: typeof query.branch === 'string' ? query.branch : undefined,
    from: typeof query.from === 'string' ? query.from : undefined,
    to: typeof query.to === 'string' ? query.to : undefined,
  };
  let state: State = parsed.error
    ? { kind: 'invalid', message: parsed.error }
    : { kind: 'initial' };
  // The organization zone is known only after the actor resolves; before any read the
  // form names it generically.
  let timeZone: string | null | undefined;
  if (parsed.controls) {
    try {
      const actor = await resolveTenantActor();
      timeZone = actor?.organization?.timezone ?? 'UTC';
      if (!actor) {
        state = { kind: 'denied' };
      } else {
        const ctx = await createTRPCContext({
          session: actor.session,
          organization: actor.organization,
          support: actor.support,
        });
        const caller = pharmacyFinanceRouter.createCaller(ctx);
        // The selected To date is inclusive; the report reads up to the next local day start.
        const { from: requestedFrom, to: requestedTo } = pharmacyCalendarDayRange(
          parsed.controls.from,
          parsed.controls.to,
          timeZone
        );
        const report = await caller.financialStatements({
          branchId: parsed.controls.branchId,
          from: requestedFrom.toISOString(),
          to: requestedTo.toISOString(),
          page: 1,
        });
        if (
          report.scope.organizationId !== actor.organization.id ||
          report.scope.branchId !== parsed.controls.branchId ||
          !isValidDate(report.from) ||
          !isValidDate(report.to) ||
          !isValidDate(report.freshness?.retrievedAt) ||
          report.from.getTime() !== requestedFrom.getTime() ||
          report.to.getTime() !== requestedTo.getTime()
        ) {
          throw new InvalidTrialBalanceError();
        }
        state = {
          kind: 'loaded',
          controls: projectTrialBalanceControl(report.accounts),
          scope: { branchId: report.scope.branchId },
          from: report.from,
          to: report.to,
          retrievedAt: report.freshness.retrievedAt,
        };
      }
    } catch (error) {
      state =
        error instanceof TRPCError &&
        ['UNAUTHORIZED', 'FORBIDDEN'].includes((error as { code: string }).code)
          ? { kind: 'denied' }
          : { kind: 'failure' };
    }
  }

  // The picker lists the branches an owner may act at; the router still checks the chosen one.
  const branches = await loadBranchOptions();

  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        eyebrow="Pharmacy accounts"
        heading="Trial-balance control"
        description="Review every returned account code through per-currency opening, movement and supplied-closing controls."
      />
      <ControlForm controls={formControls} timeZone={timeZone} branches={branches} />
      {state.kind === 'loaded' ? (
        <Results state={state} timeZone={timeZone} />
      ) : (
        <Notice state={state} />
      )}
    </div>
  );
}
