'use client';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SectionCard } from '@/components/ui/section-card';
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/components/ui/table';
import { RANKED_FIGURE_LIMIT, type ChartRow } from '@/lib/pharmacy/visual-chart';

export function VisualReportTable({
  rows,
  title,
  scope: initialScope,
  periodExcludedLines: excludedLines = 0,
  format,
  select,
  unit,
  currency,
  extra,
  ranking,
  rankingTruncated,
}: {
  rows: ChartRow[];
  ranking?: 'highest' | 'lowest';
  rankingTruncated?: boolean;
  unit: 'percent' | 'money' | 'units';
  currency: string | null;
  title: string;
  scope: string;
  periodExcludedLines?: number;
  format: (value: number) => string;
  select: (row: ChartRow) => void;
  extra?: { label: string; format: (row: ChartRow) => string };
}) {
  const noticeId = useId();
  const rankAscending = ranking === 'lowest';
  const [search, setSearch] = useState(''),
    [sort, setSort] = useState<'label' | 'value'>('value'),
    [asc, setAsc] = useState(rankAscending);
  const [exporting, setExporting] = useState(false),
    [error, setError] = useState(false);
  const [showAll, setShowAll] = useState(false);
  let scope = initialScope;
  if (excludedLines > 0) {
    const lines = excludedLines === 1 ? '1 line' : `${excludedLines} lines`;
    const posting = excludedLines === 1 ? 'a missing ledger posting' : 'missing ledger postings';
    scope += ` · ${lines} excluded across the whole period due to ${posting}.`;
  }
  const figuresTitle = title + ' · figures';
  const capNote = rankingTruncated
    ? 'The table covers only the first ' +
      RANKED_FIGURE_LIMIT.toLocaleString('en') +
      ' ranked rows. Excel includes all of those rows even when you search.'
    : '';
  const sorted =
    ranking && sort === 'value' && asc === rankAscending && rows.every((r) => r.value !== null)
      ? rows
      : [...rows].sort((a, b) => {
          if (sort === 'value' && (a.value === null || b.value === null))
            return Number(a.value === null) - Number(b.value === null);
          // Stable sort keeps the server's label and key order for tied ranks.
          if (ranking && sort === 'value' && a.value === b.value) return 0;
          const primary =
            sort === 'label' ? a.label.localeCompare(b.label) : (a.value ?? 0) - (b.value ?? 0);
          return (asc ? primary : -primary) || a.key.localeCompare(b.key);
        });
  const matching = sorted.filter((row) => row.label.toLowerCase().includes(search.toLowerCase()));
  const showToggle = ranking && rows.length > 10 && !search;
  const showFullListNote =
    !capNote && ranking && (rows.length > 10 || matching.length < rows.length);
  const describedBy = capNote || showFullListNote ? noticeId : undefined;
  const visible = ranking && !showAll && !search ? matching.slice(0, 10) : matching;
  const reordered = ranking && (sort === 'label' || asc !== rankAscending);
  const printOrder =
    sort === 'label'
      ? `by group, ${asc ? 'A to Z' : 'Z to A'}`
      : `by value, ${asc ? 'lowest first' : 'highest first'}`;
  const exportRows = ranking ? sorted : matching;
  const exclusionsOnly = rows.length === 0 && excludedLines > 0;
  const canExport = exportRows.length > 0 || exclusionsOnly;
  const canPrint = visible.length > 0 || exclusionsOnly;
  function sortBy(next: 'label' | 'value') {
    setAsc(next === sort ? !asc : next === 'label' || rankAscending);
    setSort(next);
  }
  async function excel() {
    setExporting(true);
    setError(false);
    try {
      const { reportWorkbook } = await import('@/lib/pharmacy/visual-report-workbook');
      let workbookScope = capNote ? scope + ' · ' + capNote : scope;
      if (exportRows.length < rows.length) {
        const count = exportRows.length.toLocaleString('en');
        const total = rows.length.toLocaleString('en');
        workbookScope = `Filtered results · Showing ${count} of ${total} rows. · ${scope}`;
      }
      const wb = reportWorkbook(title, workbookScope, exportRows, unit, currency, extra?.label);
      const bytes = await wb.xlsx.writeBuffer();
      const url = URL.createObjectURL(
        new Blob([new Uint8Array(bytes)], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        })
      );
      const a = document.createElement('a');
      a.href = url;
      a.download = title + '.xlsx';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setError(true);
    } finally {
      setExporting(false);
    }
  }
  return (
    <SectionCard
      title={figuresTitle}
      actions={
        <div className="flex flex-wrap gap-2 print:hidden">
          <Button
            variant="outline"
            size="touch"
            className="lg:pointer-fine:h-8"
            aria-describedby={describedBy}
            disabled={!canExport || exporting}
            onClick={excel}
          >
            {exporting ? 'Preparing workbook…' : 'Export to Excel'}
          </Button>
          <Button
            variant="outline"
            size="touch"
            className="lg:pointer-fine:h-8"
            disabled={!canPrint}
            onClick={() => window.print()}
          >
            Print / Save as PDF
          </Button>
        </div>
      }
    >
      <p className="mb-3 text-sm text-text-muted">{scope}</p>
      {capNote && (
        <p id={noticeId} role="note" className="mb-3 text-sm text-text-muted">
          {capNote}
        </p>
      )}
      {(showToggle || showFullListNote) && (
        <div className="mb-3 flex flex-wrap items-center gap-3">
          {showToggle && (
            <Button
              variant="outline"
              size="touch"
              className="lg:pointer-fine:h-8 print:hidden"
              aria-expanded={showAll}
              onClick={() => setShowAll(!showAll)}
            >
              {showAll ? 'Show first 10' : 'Show all ' + rows.length.toLocaleString('en')}
            </Button>
          )}
          {showFullListNote && (
            <p id={noticeId} className="text-sm text-text-muted">
              Excel includes the full ranked list.
            </p>
          )}
        </div>
      )}
      <label className="mb-4 flex max-w-sm flex-col gap-2 text-sm print:hidden">
        Search figures
        <Input
          type="search"
          className="h-11 lg:pointer-fine:h-8"
          aria-describedby={describedBy}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </label>
      {error && <p role="alert">The workbook could not be created. Try exporting again.</p>}
      {rows.length > 0 && (search || visible.length < rows.length) && (
        <p className="mb-3 hidden text-sm text-text-muted print:block">
          {search && 'Filtered results · '}Showing {reordered && !search && 'the first '}
          {visible.length.toLocaleString('en')} of {rows.length.toLocaleString('en')}{' '}
          {ranking && 'ranked '}
          {rows.length === 1 ? 'row' : 'rows'}
          {reordered && visible.length > 0 && ` ${printOrder}`}.
        </p>
      )}
      <Table
        containerProps={{
          role: 'region',
          'aria-label': figuresTitle,
          tabIndex: 0,
          className:
            'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        }}
      >
        <TableHeader>
          <TableRow>
            {(['label', 'value'] as const).map((key) => (
              <TableHead
                key={key}
                className={key === 'value' ? 'text-right' : ''}
                aria-sort={key === sort ? (asc ? 'ascending' : 'descending') : 'none'}
              >
                <Button
                  variant="ghost"
                  size="touch"
                  className="my-2 lg:pointer-fine:h-8 print:hidden"
                  onClick={() => sortBy(key)}
                >
                  {key === 'label' ? 'Group' : 'Value'} {sort === key ? (asc ? '↑' : '↓') : ''}
                </Button>
                <span className="hidden print:inline">{key === 'label' ? 'Group' : 'Value'}</span>
              </TableHead>
            ))}
            {extra && <TableHead className="text-right">{extra.label}</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {visible.map((row) => (
            <TableRow key={row.key}>
              <TableCell>
                <Button
                  variant="ghost"
                  size="touch"
                  className="min-w-11 lg:pointer-fine:h-8 lg:pointer-fine:min-w-0 print:hidden"
                  onClick={() => select(row)}
                >
                  {row.label}
                </Button>
                <span className="hidden print:inline">{row.label}</span>
                {row.excluded > 0 && (
                  <span className="block text-xs text-warning">{row.excluded} excluded</span>
                )}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {row.value === null ? 'Unavailable' : format(row.value)}
              </TableCell>
              {extra && (
                <TableCell className="text-right tabular-nums">{extra.format(row)}</TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {!visible.length && (
        <p className="py-4 text-sm text-text-muted">
          {rows.length
            ? 'No matching groups. Change the search.'
            : exclusionsOnly && ranking
              ? 'No medicine had positive net revenue from posted sales and returns.'
              : 'No figures for these dates and branches.'}
        </p>
      )}
    </SectionCard>
  );
}
