import { AddMedicineForm } from '@/components/pharmacy/add-medicine-form';
import { CatalogueApprovalQueue } from '@/components/pharmacy/catalogue-approval-queue';
import type { Metadata } from 'next';
import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { StagedMedicineCatalogue } from '@/components/pharmacy/staged-medicine-catalogue';

import { MedicineReferenceDisclosure } from '@/components/pharmacy/medicine-reference-disclosure';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { medicineConnectorHealth } from '@/lib/pharmacy/licensed-reference-connectors';
import { createTRPCContext } from '@/server/trpc';
import { can, subjectFromSession } from '@/lib/abac';

export const metadata: Metadata = { title: 'Medicine catalog' };

export default async function MedicineReferencePage({
  searchParams = Promise.resolve({}),
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const ctx = await createTRPCContext();
  const sessionUser = ctx.session?.user;
  // DEV-19: a pharmacist who holds the catalogue review permission but is not a
  // workspace administrator reviews proposals in the queue. The server checks
  // every read and decision again.
  if (
    sessionUser &&
    sessionUser.role !== 'ADMIN' &&
    (await can(subjectFromSession(sessionUser), 'pharmacy:catalogue-review', undefined, {
      db: ctx.db,
      source: 'TRPC',
      ip: ctx.requestMeta?.ip ?? null,
    }))
  ) {
    return (
      <div className="min-w-0 space-y-6">
        <PageHeader
          eyebrow="Pharmacy / catalog governance"
          heading="Catalog review"
          description="Approve or reject catalog edits submitted for review."
        />
        <CatalogueApprovalQueue reviewerView />
      </div>
    );
  }
  if (sessionUser?.role !== 'ADMIN') {
    return (
      <div className="min-w-0 space-y-6">
        <PageHeader
          eyebrow="Pharmacy / catalog governance"
          heading="Medicine catalog"
          description="Review and add medicines to your catalog."
        />
        <SectionCard title="You cannot open the medicine catalog" titleLevel={2}>
          <p className="text-sm text-text-muted">
            You cannot open the medicine catalog. Ask the owner.
          </p>
          <Link
            href="/pharmacy/counter"
            className={`${buttonVariants({ variant: 'outline' })} mt-4`}
          >
            Back to the Counter
          </Link>
        </SectionCard>
      </div>
    );
  }
  return (
    <div className="min-w-0 space-y-6">
      {await StagedMedicineCatalogue({ searchParams, ctx })}
      <CatalogueApprovalQueue />
      <AddMedicineForm />
      <MedicineReferenceDisclosure health={medicineConnectorHealth()} />
    </div>
  );
}
