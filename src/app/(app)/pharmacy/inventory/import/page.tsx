import type { Metadata } from 'next';
import { OwnerImportWizard } from '@/components/pharmacy/owner-import-wizard';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { pageCapabilityAllowed } from '@/lib/pharmacy/page-capability';

export const metadata: Metadata = { title: 'Import opening stock · Pharmacy inventory' };

export default async function OwnerOpeningStockImportPage({
  searchParams,
}: {
  searchParams?: Promise<{ branch?: string | string[] }>;
} = {}) {
  // Refuse at page level a person the import procedures would refuse anyway.
  if (!(await pageCapabilityAllowed('pharmacyOwnerImport.options')))
    return (
      <div className="min-w-0 space-y-6">
        <PageHeader
          eyebrow="Pharmacy / inventory"
          heading="Import opening stock"
          description="Bring opening stock into the pharmacy from a CSV or XLSX file."
        />
        <SectionCard title="Permission required" titleLevel={2}>
          <p role="alert" className="text-sm text-text-muted">
            Ask your administrator for access to import opening stock.
          </p>
        </SectionCard>
      </div>
    );
  const branch = (await searchParams)?.branch;
  // A repeated or empty hint must never silently choose a different branch.
  const initialBranchId = Array.isArray(branch) ? '' : branch;
  return <OwnerImportWizard key={initialBranchId} initialBranchId={initialBranchId} />;
}
