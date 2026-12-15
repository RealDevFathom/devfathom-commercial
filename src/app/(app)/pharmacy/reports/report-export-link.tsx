import { buttonVariants } from '@/components/ui/button';
import type { PharmacyReportExport } from '@/lib/pharmacy/report-csv';

/**
 * Download link for a Reports table as CSV, carrying the screen's current filters. Render it only
 * for users with reports:financial; the export route enforces the same rule on the server.
 */
export function ReportExportLink({
  report,
  branch,
  supplier,
  ingredient,
  batch,
  from,
  to,
  table,
}: {
  report: PharmacyReportExport;
  branch?: string;
  supplier?: string;
  ingredient?: string;
  batch?: string;
  from: string;
  to: string;
  /** Table name for screen readers, e.g. "branch comparison". */
  table: string;
}) {
  const params = new URLSearchParams({ report, ...(branch ? { branch } : {}), from, to });
  if (supplier) params.set('supplier', supplier);
  if (ingredient) params.set('ingredient', ingredient);
  if (batch) params.set('batch', batch);
  return (
    <a
      className={buttonVariants({ variant: 'outline', size: 'touch', className: 'print:hidden' })}
      download
      href={`/api/pharmacy/reports/export?${params.toString()}`}
    >
      Export CSV<span className="sr-only">: {table}</span>
    </a>
  );
}
