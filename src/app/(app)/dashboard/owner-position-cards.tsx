import Link from 'next/link';
import { SectionCard } from '@/components/ui/section-card';
import { percentage, type Branch, type Money } from './owner-trade-charts';
import type { PharmacyWidgetKey } from '@/lib/pharmacy/dashboard';
import styles from './owner-charts.module.css';

type Value = number | null;
type Metrics = Record<string, Value | undefined>;
type Comparison = {
  branchId: string;
  branchName: string;
  salesMinor: Value;
  marginMinor: Value;
  lostDemandEstimateMinor: Value;
  expiryAtRiskMinor: Value;
  khataAgingMinor: Value;
};
const branchColumns = [
  'Branch',
  'Sales and margin',
  'Sales',
  'Margin %',
  'Lost sales',
  'Expiring in 30 days',
  'Khata overdue',
];
const colors = ['var(--text-strong)', 'var(--warning)', 'var(--chart-3)', 'var(--accent-brand)'];
type AmountKey = Exclude<keyof Comparison, 'branchId' | 'branchName'>;
export function BranchComparison({
  rows,
  selected,
  pick,
  money,
  periodLabel = 'Today',
}: {
  periodLabel?: string;
  rows: Comparison[];
  selected: string;
  pick: (id: string) => void;
  money: Money;
}) {
  const max = Math.max(1, ...rows.map((row) => row.salesMinor ?? 0));
  const total = (key: AmountKey) =>
    rows.every((r) => r[key] != null) ? rows.reduce((n, r) => n + r[key]!, 0) : null;
  const sales = total('salesMinor');
  const leader = rows.reduce<Comparison | undefined>(
    (a, r) => (!a || (r.salesMinor ?? 0) > (a.salesMinor ?? 0) ? r : a),
    undefined
  );
  const figures = (row: Pick<Comparison, AmountKey>) =>
    [
      money(row.salesMinor),
      percentage(row.marginMinor, row.salesMinor),
      money(row.lostDemandEstimateMinor),
      money(row.expiryAtRiskMinor),
      money(row.khataAgingMinor),
    ].map((value, i) => (
      <span key={i} className={styles.cell} role="cell">
        <small>{branchColumns[i + 2]}</small>
        <b>{value}</b>
      </span>
    ));
  return (
    <SectionCard className={styles.panel}>
      <div className={styles.chartHead}>
        <h2>Branches · {periodLabel.toLowerCase()}</h2>
        <Link href="/pharmacy/reports/branch-comparison">Compare branches</Link>
      </div>
      <p>
        {leader && sales ? (
          <>
            {leader.branchName} brings in <b>{percentage(leader.salesMinor, sales)}</b> of
            selected-period sales.{' '}
          </>
        ) : null}
        Pick a branch to see only its figures. Stock and credit columns show current position when
        available; historical snapshots are unavailable.
      </p>
      <div
        className={styles.branchTable}
        role="table"
        aria-label={`Branches · ${periodLabel.toLowerCase()}`}
      >
        <div role="row" className={styles.branchHead}>
          {branchColumns.map((c) => (
            <span key={c} role="columnheader">
              {c}
            </span>
          ))}
        </div>
        {rows.map((r) => (
          <div
            role="row"
            key={r.branchId}
            className={styles.branchRow}
            data-selected={selected === r.branchId}
            data-dim={Boolean(selected && selected !== r.branchId)}
          >
            <span role="cell">
              <button
                type="button"
                className={styles.rowAction}
                aria-label={'Compare ' + r.branchName}
                aria-pressed={selected === r.branchId}
                onClick={() => pick(selected === r.branchId ? '' : r.branchId)}
              >
                {r.branchName}
              </button>
              <small>{percentage(r.salesMinor, sales)} of sales</small>
            </span>
            <span
              role="cell"
              className={styles.track}
              aria-label={'Sales ' + money(r.salesMinor) + ', margin ' + money(r.marginMinor)}
            >
              <i style={{ width: (100 * (r.salesMinor ?? 0)) / max + '%' }}>
                <i
                  className={styles.margin}
                  style={{
                    width:
                      Math.min(
                        100,
                        Math.max(0, (100 * (r.marginMinor ?? 0)) / (r.salesMinor || 1))
                      ) + '%',
                  }}
                />
              </i>
            </span>
            {figures(r)}
          </div>
        ))}
        <div role="row" className={styles.branchTotal}>
          <b role="cell">All branches</b>
          <span role="cell" />
          {figures({
            salesMinor: sales,
            marginMinor: total('marginMinor'),
            lostDemandEstimateMinor: total('lostDemandEstimateMinor'),
            expiryAtRiskMinor: total('expiryAtRiskMinor'),
            khataAgingMinor: total('khataAgingMinor'),
          })}
        </div>
      </div>
    </SectionCard>
  );
}
export function PositionCard({
  title,
  sentence,
  href,
  link,
  children,
}: {
  title: string;
  sentence: React.ReactNode;
  href: string;
  link: string;
  children: React.ReactNode;
}) {
  return (
    <SectionCard className={styles.panel}>
      <h2>{title}</h2>
      <p>{sentence}</p>
      <div className={styles.positionBody}>{children}</div>
      <Link className={styles.bottomLink} href={href}>
        {link}
      </Link>
    </SectionCard>
  );
}
export function Expiry({
  metrics: m,
  money,
  href,
}: {
  metrics: Metrics;
  money: Money;
  href: string;
}) {
  const values = [30, 60, 90, 180].map((day) => ({ day, value: m['expiryValueMinor' + day] })),
    max = Math.max(1, ...values.map((r) => r.value ?? 0));
  return (
    <PositionCard
      title="Stock about to expire"
      sentence={
        values[0]?.value != null ? (
          <>
            <b>{money(values[0].value)}</b> of stock expires within 30 days.
          </>
        ) : (
          'Expiry values are not available yet.'
        )
      }
      href={href}
      link="See the batches"
    >
      <div
        className={styles.expiry}
        role="img"
        aria-label={values.map((v) => v.day + ' days ' + money(v.value)).join(', ')}
      >
        {values.map(({ day, value }, i) => (
          <div key={day}>
            <b>{money(value, true)}</b>
            <i
              style={{
                height: ((value ?? 0) / max) * 65 + '%',
                background: [
                  'var(--destructive)',
                  'var(--warning)',
                  'var(--chart-3)',
                  'var(--chart-3)',
                ][i],
              }}
            />
            <small>{day} days</small>
          </div>
        ))}
      </div>
    </PositionCard>
  );
}
export function Balances({
  metrics: m,
  money,
  href,
}: {
  metrics: Metrics;
  money: Money;
  href: string;
}) {
  const bars = [
    ['You owe suppliers', m.accountsPayableMinor, 'var(--text-strong)'],
    ['Customers owe you', m.accountsReceivableMinor, 'var(--chart-3)'],
    ['Khata overdue', m.khataAgingMinor, 'var(--warning)'],
  ] as const;
  const max = Math.max(1, ...bars.map((b) => Math.abs(b[1] ?? 0)));
  return (
    <PositionCard
      title="Money owed"
      sentence={
        m.openClaims == null ? (
          'Supplier claims are not available yet.'
        ) : (
          <>
            <b>{m.openClaims}</b> supplier {m.openClaims === 1 ? 'claim is' : 'claims are'} still
            open.
          </>
        )
      }
      href={href}
      link="Open money"
    >
      <div className={styles.balances}>
        {bars.map(([name, v, color]) => (
          <div key={name}>
            <div>
              {name}
              <b>{v == null ? 'Not available yet' : money(v)}</b>
            </div>
            <span className={styles.track} aria-hidden>
              <i style={{ background: color, width: (100 * Math.abs(v ?? 0)) / max + '%' }} />
            </span>
          </div>
        ))}
      </div>
    </PositionCard>
  );
}
export function Reorder({
  metrics: m,
  branches,
  counts,
  selected,
  href,
}: {
  metrics: Metrics;
  branches: Branch[];
  counts: { branchId: string; count: Value }[];
  selected: string;
  href: string;
}) {
  const rows = branches.map((b, i) => ({
    ...b,
    count: counts.find((r) => r.branchId === b.id)?.count ?? null,
    color: colors[i % colors.length],
  }));
  return (
    <PositionCard
      title="Stock to reorder"
      sentence={
        m.recommendedOrders == null ? (
          'Purchase order recommendations have not been calculated yet.'
        ) : (
          <>
            <b>{m.recommendedOrders}</b> purchase{' '}
            {m.recommendedOrders === 1 ? 'order is' : 'orders are'} ready to review.
          </>
        )
      }
      href={href}
      link="Review orders"
    >
      <div className={styles.stockFigure}>
        <b>{m.openStockSignals ?? '—'}</b>{' '}
        {m.openStockSignals == null ? 'Not calculated yet' : 'medicines low or out of stock'}
      </div>
      <div
        className={styles.split}
        role="img"
        aria-label={rows.map((r) => r.name + ' ' + (r.count ?? 'not calculated')).join(', ')}
      >
        {rows
          .filter((r) => r.count)
          .map((r) => (
            <i
              key={r.id}
              style={{
                flex: r.count!,
                background: r.color,
                opacity: selected && selected !== r.id ? 0.45 : 1,
              }}
            />
          ))}
      </div>
      <div className={styles.list}>
        {rows.map((r) => (
          <div key={r.id}>
            <i style={{ background: r.color }} />
            {r.name}
            <b>{r.count ?? '—'}</b>
          </div>
        ))}
      </div>
    </PositionCard>
  );
}
export function Safety({
  metrics: m,
  count,
  visible,
  href,
}: {
  metrics: Metrics;
  count: number;
  visible: (k: PharmacyWidgetKey) => boolean;
  href: string;
}) {
  const coverage = m.pharmacistCoverage,
    missing = coverage != null ? Math.max(0, count - coverage) : null;
  const issues = [
    'openReceivingExceptions',
    'agingFiscalDocuments',
    'rejectedFiscalDocuments',
    'deviceFiscalOfflineExceptions',
  ].map((k) => m[k]);
  const exceptions = issues.every((n) => n != null)
    ? issues.reduce<number>((s, n) => s + n!, 0)
    : null;
  const rows = [
    ...(visible('coverage')
      ? [
          [
            'Pharmacists on duty',
            coverage != null ? coverage + ' of ' + count : '—',
            missing == null ? 'neutral' : missing ? 'bad' : 'good',
          ],
        ]
      : []),
    ...(visible('safety')
      ? [
          ['Recalls open', m.openRecalls, m.openRecalls ? 'bad' : 'good'],
          ['Units in quarantine', m.quarantineUnits, m.quarantineUnits ? 'warn' : 'good'],
          ['Safety checks waiting', m.safetyQueue, m.safetyQueue ? 'warn' : 'good'],
        ]
      : []),
    ...(visible('exceptions')
      ? [['Other problems', exceptions, exceptions ? 'warn' : 'good']]
      : []),
  ] as [string, number | string | null | undefined, string][];
  const sentence =
    visible('coverage') && missing
      ? missing + (missing === 1 ? ' branch has' : ' branches have') + ' no pharmacist on duty.'
      : visible('safety') && m.openRecalls != null
        ? m.openRecalls === 0
          ? 'No recalls are open.'
          : m.openRecalls + (m.openRecalls === 1 ? ' recall is' : ' recalls are') + ' open.'
        : visible('coverage') && missing === 0
          ? 'Every selected branch has pharmacist cover.'
          : 'Some safety figures are not available yet.';
  return (
    <PositionCard title="Safety and cover" sentence={sentence} href={href} link="Open safety">
      <div className={styles.safety}>
        {visible('coverage') && (
          <div
            className={styles.ring}
            role="img"
            aria-label={(coverage ?? 'Unknown') + ' of ' + count + ' pharmacists on duty'}
          >
            <svg viewBox="0 0 100 100" aria-hidden>
              <circle cx="50" cy="50" r="43" />
              <circle
                cx="50"
                cy="50"
                r="43"
                pathLength="100"
                strokeDasharray={Math.min(100, (100 * (coverage ?? 0)) / (count || 1)) + ' 100'}
              />
            </svg>
            <strong>
              {coverage ?? '—'}/{count}
              <small>on duty</small>
            </strong>
          </div>
        )}
        <div className={styles.list}>
          {rows.map(([name, value, tone]) => (
            <div key={name}>
              <i
                style={{
                  background:
                    value == null
                      ? 'var(--text-muted)'
                      : tone === 'bad'
                        ? 'var(--destructive)'
                        : tone === 'warn'
                          ? 'var(--warning)'
                          : 'var(--success)',
                }}
              />
              {name}
              <b>{value ?? '—'}</b>
            </div>
          ))}
        </div>
      </div>
    </PositionCard>
  );
}
