import Link from 'next/link';
import { Button, buttonVariants } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { SHOP_SCREEN_COPY as screenCopy } from '@/lib/pharmacy/plain-language';

export function VisualReportHeader({
  href,
  reason,
  errorId,
}: {
  href?: string;
  reason?: string;
  errorId?: string;
}) {
  return (
    <PageHeader
      eyebrow={screenCopy.reports.pharmacyOperations}
      heading={screenCopy.reports.reports}
      description="Explore activity and compare periods across your branches."
      actions={
        href ? (
          <Link
            className={buttonVariants({ variant: 'outline', className: 'print:hidden' })}
            href={href}
          >
            Operational reports
          </Link>
        ) : (
          <div className="max-w-sm space-y-2 print:hidden">
            <Button
              disabled
              variant="outline"
              aria-describedby={errorId ?? 'operational-report-limit'}
            >
              Operational reports
            </Button>
            {reason && (
              <p id="operational-report-limit" role="status" className="text-sm text-text-muted">
                {reason}
              </p>
            )}
          </div>
        )
      }
    />
  );
}
