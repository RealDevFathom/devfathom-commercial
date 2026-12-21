import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { TRPCError } from '@trpc/server';

import { csvCell } from '@/lib/csv';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import {
  InvalidLiquidityKpiSourceError,
  LIQUIDITY_KPI_COVERAGE,
  projectLiquidityKpi,
  type LiquidityKpi,
  type LiquidityKpiCurrency,
  type LiquidityKpiFlag,
} from '@/lib/pharmacy/accounts/liquidity-kpi';
import { BranchSelect, loadBranchOptions, type BranchOption } from '../branch-picker';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { pharmacyFinanceRouter } from '@/server/routers/pharmacy-finance';
import { createTRPCContext } from '@/server/trpc';
import { formatWorkspaceDate, formatWorkspaceDateTime, workspaceZoneLabel } from '@/lib/timezone';
import { pharmacyCalendarDayRange } from '@/lib/pharmacy/business-day';
import { ExportCsv } from './export-csv';

export const metadata: Metadata = { title: 'Posted cash coverage · Pharmacy accounts' };

type Query = { branch?: string | string[]; cutoff?: string | string[] };
type Controls = { branchId: string; cutoff: string };
type State =
  | { kind: 'initial' }
  | { kind: 'invalid'; message: string }
  | { kind: 'denied' }
  | { kind: 'failure' }
  | {
      kind: 'loaded';
      kpi: LiquidityKpi;
      branchId: string;
      through: string;
      cutoff: Date;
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
  const values = [query.branch, query.cutoff];
  if (values.every((value) => value === undefined)) return {};
  if (values.some((value) => typeof value !== 'string')) {
    return { error: 'Choose one branch and one end date.' };
  }
  const [branchValue, cutoffValue] = values as [string, string];
  const branchId = branchValue.trim();
  if (!branchId || branchId.length > 128 || !day(cutoffValue)) {
    return { error: 'Choose a valid branch and a valid end date.' };
  }
  return { controls: { branchId, cutoff: cutoffValue } };
}

function minor(value: string): string {
  const negative = value.startsWith('-');
  const digits = (negative ? value.slice(1) : value).padStart(3, '0');
  return `${negative ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

const FLAG_LABEL: Record<LiquidityKpiFlag, string> = {
  NEGATIVE_CASH: 'Negative cash',
  NEGATIVE_BANK: 'Negative bank',
  DEBIT_ACCOUNTS_PAYABLE: 'Debit payables',
  DEBIT_GOODS_RECEIVED_ACCRUAL: 'Debit goods-received accrual',
};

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
      <form method="get" className="grid gap-4 md:grid-cols-3 md:items-end">
        <label className="grid gap-2 text-sm">
          Branch
          <BranchSelect
            branchId={controls?.branchId}
            branches={branches}
            describedBy="branch-help"
          />
        </label>
        <label className="grid gap-2 text-sm">
          To ({zone})
          <Input
            className="min-h-11"
            aria-describedby="coverage-end-help"
            name="cutoff"
            type="date"
            defaultValue={controls?.cutoff}
            required
          />
        </label>
        <Button type="submit" className="min-h-11">
          Read coverage
        </Button>
      </form>
      <p id="coverage-end-help" className="mt-3 text-sm text-text-muted">
        Includes the whole day selected in the To field.
      </p>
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
      'Select one branch and an end date in your workspace timezone. No financial source has been read.',
    ],
    invalid: ['Report controls need attention', state.kind === 'invalid' ? state.message : ''],
    denied: [
      'Posted cash coverage unavailable',
      'Your authenticated tenant, active branch, Pharmacy Reports licence and owner report permissions must all allow this read.',
    ],
    failure: [
      'Posted-ledger source unavailable',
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

function coverageStatus(row: LiquidityKpiCurrency) {
  switch (row.unavailableReason) {
    case 'NO_RECORDED_LIABILITIES':
      return {
        status: 'unavailable',
        tone: 'neutral',
        label: 'Unavailable: no liabilities',
      } as const;
    case 'NONPOSITIVE_LIABILITIES':
      return {
        status: 'unavailable',
        tone: 'warning',
        label: 'Unavailable: liabilities ≤ 0',
      } as const;
    default:
      return { status: 'calculated', tone: 'info', label: 'Calculated' } as const;
  }
}

const BALANCE_COLUMNS = [
  ['Cash in hand', 'cashMinor'],
  ['Cash in bank', 'bankMinor'],
  ['Accounts payable', 'accountsPayableMinor'],
  ['Goods-received accrual', 'goodsReceivedAccrualMinor'],
  ['Card refunds payable', 'providerRefundLiabilityMinor'],
] as const;

// A validated decimal is a spreadsheet number, including when negative. All other
// values still use the standard formula-safe CSV encoder.
function csvDecimal(value: string): string {
  return /^-?\d+\.\d+$/.test(value) ? `"${value}"` : csvCell(value);
}

function coverageCsv(state: Extract<State, { kind: 'loaded' }>, timeZone?: string | null) {
  const rows = state.kpi.currencies;
  // Keep other recorded currencies separate and never label them as rupees.
  const unit = rows.every((row) => row.currency === 'PKR') ? 'Rs' : 'recorded currency';
  const header = [
    'Source',
    'Branch ID',
    'Through date',
    'Workspace timezone',
    'Posted before (Greenwich Mean Time)',
    'Report read at (Greenwich Mean Time)',
    'Currency',
    ...BALANCE_COLUMNS.map(([label]) => `${label} (${unit})`),
    `Total cash and bank (${unit})`,
    `Total bills owed (${unit})`,
    'Coverage ratio (4 decimals)',
    'Status',
    'Flags',
  ].map(csvCell);
  return [
    header,
    ...rows.map((row) => [
      ...[
        LIQUIDITY_KPI_COVERAGE,
        state.branchId,
        state.through,
        workspaceZoneLabel(timeZone),
        state.cutoff.toISOString(),
        state.retrievedAt.toISOString(),
        row.currency,
      ].map(csvCell),
      ...BALANCE_COLUMNS.map(([, key]) => csvDecimal(minor(row[key]))),
      csvDecimal(minor(row.numeratorMinor)),
      csvDecimal(minor(row.denominatorMinor)),
      csvDecimal(row.ratioDecimal ?? ''),
      csvCell(coverageStatus(row).label),
      csvCell(row.flags.map((flag) => FLAG_LABEL[flag]).join(', ')),
    ]),
  ]
    .map((line) => line.join(','))
    .join('\r\n');
}

const RESULT_COLUMNS = [
  ...BALANCE_COLUMNS.map(([label]) => label),
  'Cash and bank vs bills owed',
  'Coverage',
  'Status',
  'Flags',
];

function resultValues(row: LiquidityKpiCurrency): ReactNode[] {
  return [
    ...BALANCE_COLUMNS.map(([, key]) => minor(row[key])),
    `${minor(row.numeratorMinor)} / ${minor(row.denominatorMinor)}`,
    row.ratioDecimal ?? '—',
    <StatusPill key="status" {...coverageStatus(row)} className="max-sm:whitespace-normal" />,
    row.flags.length ? (
      <span key="flags" className="inline-flex flex-wrap justify-end gap-1">
        {row.flags.map((flag) => (
          <StatusPill
            key={flag}
            status={flag}
            tone="warning"
            label={FLAG_LABEL[flag]}
            className="max-sm:whitespace-normal"
          />
        ))}
      </span>
    ) : (
      <span key="flags" className="text-text-muted">
        None
      </span>
    ),
  ];
}

function CoverageRows({ rows }: { rows: LiquidityKpiCurrency[] }) {
  return (
    <>
      <div className="mt-4 space-y-3 sm:hidden">
        {rows.map((row) => {
          const values = resultValues(row);
          return (
            <section key={row.currency} className="rounded-md border border-border-subtle">
              <h3 className="wrap-anywhere border-b border-border-subtle bg-muted/40 px-3 py-2 font-mono text-sm font-semibold">
                {row.currency}
              </h3>
              <dl className="divide-y divide-border-subtle px-3 text-sm">
                {RESULT_COLUMNS.map((label, index) => (
                  <div key={label} className="grid grid-cols-2 items-start gap-3 py-2.5">
                    <dt className="text-text-muted">{label}</dt>
                    <dd className="wrap-anywhere min-w-0 text-right font-mono tabular-nums">
                      {values[index]}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          );
        })}
      </div>
      <div
        role="region"
        aria-label="Liquidity by currency"
        tabIndex={0}
        className="mt-4 hidden overflow-x-auto sm:block focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <table className="w-full text-sm tabular-nums">
          <thead className="font-mono text-xs uppercase">
            <tr>
              {['Currency', ...RESULT_COLUMNS].map((label) => (
                <th key={label} scope="col" className="p-3 text-right first:text-left">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const values = resultValues(row);
              return (
                <tr key={row.currency} className="border-t border-border-subtle hover:bg-muted/40">
                  <th scope="row" className="p-3 text-left font-medium">
                    {row.currency}
                  </th>
                  {RESULT_COLUMNS.map((label, index) => (
                    <td key={label} className="p-3 text-right font-mono">
                      {values[index]}
                    </td>
                  ))}
                </tr>
              );
            })}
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
  const { kpi } = state;
  return (
    <SectionCard
      title={kpi.empty ? 'No posted cash or liability balances' : 'Coverage by recorded currency'}
      titleLevel={2}
      className="max-sm:[&>div:first-child]:flex-wrap"
      actions={kpi.empty ? undefined : <ExportCsv csv={coverageCsv(state, timeZone)} />}
    >
      <p className="text-sm text-text-muted">
        Closing balances through {formatWorkspaceDate(state.through, 'UTC')} (inclusive). Source:
        posted accounts. Retrieved {formatWorkspaceDateTime(state.retrievedAt, timeZone)}.{' '}
        {LIQUIDITY_KPI_COVERAGE}
      </p>
      <p className="mt-2 text-sm text-text-muted">
        Coverage = (cash + bank) ÷ (accounts payable + goods-received accrual + card provider
        refunds payable), each currency separately. This is a posted-ledger indicator, not a
        solvency, current or quick ratio, and currencies are never converted or combined.
      </p>
      {kpi.empty ? (
        <p className="mt-4 text-sm">
          No posted cash, bank, accounts payable, goods-received accrual or provider refund
          liability rows were returned; this does not prove zero balances.
        </p>
      ) : (
        <CoverageRows rows={kpi.currencies} />
      )}
    </SectionCard>
  );
}

export default async function LiquidityKpiPage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const parsed = parseQuery(query);
  const formControls = {
    branchId: typeof query.branch === 'string' ? query.branch : undefined,
    cutoff: typeof query.cutoff === 'string' ? query.cutoff : undefined,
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
        // Closing balances include all earlier postings. Read the selected calendar
        // day on the workspace clock, ending exclusively at the next local midnight.
        const through = parsed.controls.cutoff;
        const { from, to: cutoff } = pharmacyCalendarDayRange(through, through, timeZone);
        const report = await caller.financialStatements({
          branchId: parsed.controls.branchId,
          from: from.toISOString(),
          to: cutoff.toISOString(),
          page: 1,
        });
        if (
          report.scope.organizationId !== actor.organization.id ||
          report.scope.branchId !== parsed.controls.branchId ||
          !isValidDate(report.to) ||
          !isValidDate(report.freshness?.retrievedAt) ||
          report.to.getTime() !== cutoff.getTime()
        ) {
          throw new InvalidLiquidityKpiSourceError();
        }
        state = {
          kind: 'loaded',
          kpi: projectLiquidityKpi(report.accounts),
          branchId: report.scope.branchId,
          through,
          cutoff: report.to,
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
        heading="Posted cash coverage"
        description="Compare posted cash and bank balances with posted payables, goods-received accruals and provider refund liabilities, per recorded currency."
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
