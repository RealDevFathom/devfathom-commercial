import { SelectField as StudioSelect } from '@/components/ui/select-field';
import type { Metadata } from 'next';
import Link from 'next/link';

import { BranchAssignmentRequired } from '@/components/pharmacy/inventory/branch-assignment-required';
import { ShelfLabelPrintPanel } from '@/components/pharmacy/inventory/shelf-label-print-panel';
import { Button, buttonVariants } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { hasModule } from '@/lib/entitlements';
import { can, subjectFromSession } from '@/lib/abac';
import type { ShelfLabelSheet, ShelfLabelSource } from '@/lib/pharmacy/shelf-label-source';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import {
  admittedInventoryBranchIds,
  pharmacyInventoryRouter,
} from '@/server/routers/pharmacy-inventory';
import { createTRPCContext } from '@/server/trpc';

export const metadata: Metadata = { title: 'Print labels' };

const formRowClass = 'grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-end gap-2';

const inputClass =
  'mt-1 min-h-11 w-full rounded-[var(--radius-sm)] border border-border-default bg-surface-raised px-3 text-sm text-text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

async function tenantContext() {
  const actor = await resolveTenantActor();
  if (!actor) return null;
  return createTRPCContext({
    session: actor.session,
    organization: actor.organization,
    support: actor.support,
  });
}

const list = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value : value ? [value] : [])
    .map((entry) => entry.trim())
    .filter(Boolean);

/**
 * DEV-90 — print shelf and price stickers for stock without a usable barcode,
 * from a posted goods receipt (`?receipt=`), a medicine list (`?medicine=`) or
 * a search (`?q=`).
 */
export default async function PharmacyShelfLabelsPage({
  searchParams,
}: {
  searchParams: Promise<{
    branch?: string;
    receipt?: string;
    q?: string;
    medicine?: string | string[];
  }>;
}) {
  const query = await searchParams;
  const ctx = await tenantContext();
  const moduleEnabled = ctx ? hasModule(ctx.entitlements, 'pharmacy-inventory') : false;
  const permitted =
    ctx?.session?.user && moduleEnabled
      ? await can(subjectFromSession(ctx.session.user), 'pharmacy:inventory', undefined, {
          db: ctx.db,
        })
      : false;
  const header = (
    <PageHeader
      eyebrow="Pharmacy operations · Inventory"
      heading="Print labels"
      description="Print shelf and price stickers for medicine packs and loose strips."
    />
  );
  if (!ctx?.session?.user || !moduleEnabled || !permitted) {
    return (
      <div className="min-w-0 space-y-6">
        {header}
        <SectionCard title={moduleEnabled ? 'Permission required' : 'Inventory module unavailable'}>
          <p className="text-sm text-text-muted">
            {moduleEnabled
              ? 'Ask a workspace administrator for pharmacy inventory access.'
              : 'Enable Pharmacy Inventory in workspace modules to print shelf labels.'}
          </p>
        </SectionCard>
      </div>
    );
  }

  const organizationId = ctx.organization!.id;
  const branches = await ctx.db.pharmacyBranch.findMany({
    where: { organizationId, active: true },
    orderBy: { name: 'asc' },
    select: { id: true, name: true, city: true },
  });
  const admitted = await admittedInventoryBranchIds(ctx);
  const workingBranches = branches.filter((item) => admitted.has(item.id));
  const branch =
    workingBranches.find((item) => item.id === query.branch) ?? workingBranches[0] ?? null;
  if (!branch) {
    return (
      <div className="min-w-0 space-y-6">
        {header}
        {branches.length > 0 ? (
          <BranchAssignmentRequired canAssign={ctx.session.user.role === 'ADMIN'} />
        ) : (
          <SectionCard title="Create an active branch first">
            <p className="text-sm text-text-muted">
              You need a branch to print shelf labels. Finish pharmacy setup to add one.
            </p>
          </SectionCard>
        )}
      </div>
    );
  }

  const receipts = await ctx.db.pharmacyGoodsReceipt.findMany({
    where: { organizationId, branchId: branch.id, status: 'POSTED' },
    orderBy: { postedAt: 'desc' },
    take: 20,
    select: { id: true, reference: true, supplierInvoiceRef: true },
  });

  const searchText = (query.q ?? '').trim();
  const medicineIds = list(query.medicine).slice(0, 100);
  const source: ShelfLabelSource | null = query.receipt
    ? { kind: 'RECEIPT', goodsReceiptId: query.receipt }
    : medicineIds.length > 0
      ? { kind: 'MEDICINES', medicineIds }
      : searchText.length >= 2
        ? { kind: 'SEARCH', query: searchText.slice(0, 120) }
        : null;

  let sheet: ShelfLabelSheet | null = null;
  let failure: string | null = null;
  if (source) {
    try {
      sheet = await pharmacyInventoryRouter
        .createCaller(ctx)
        .shelfLabels({ branchId: branch.id, source });
    } catch {
      failure =
        'The labels could not be loaded. Check your inventory access and selection, then retry.';
    }
  }

  return (
    <div className="min-w-0 space-y-6">
      {header}
      <SectionCard title="Choose what to label">
        <div className="grid gap-5 lg:grid-cols-2">
          <form className={formRowClass} method="get">
            <input name="branch" type="hidden" value={branch.id} />
            <label className="min-w-0 text-sm text-text-body">
              Delivery receipt
              <StudioSelect
                className={inputClass}
                defaultValue={query.receipt ?? ''}
                disabled={receipts.length === 0}
                name="receipt"
                required
              >
                <option value="" disabled>
                  {receipts.length === 0 ? 'No receipts yet' : 'Select a receipt'}
                </option>
                {receipts.map((receipt) => (
                  <option key={receipt.id} value={receipt.id}>
                    {receipt.reference} · invoice {receipt.supplierInvoiceRef}
                  </option>
                ))}
              </StudioSelect>
            </label>
            <Button disabled={receipts.length === 0} size="touch" type="submit" variant="secondary">
              Show labels
            </Button>
          </form>
          <form className={formRowClass} method="get">
            <input name="branch" type="hidden" value={branch.id} />
            <label className="min-w-0 text-sm text-text-body">
              Medicine
              <input
                className={inputClass}
                defaultValue={searchText}
                maxLength={120}
                minLength={2}
                name="q"
                placeholder="Name or barcode"
                required
                type="search"
              />
            </label>
            <Button size="touch" type="submit" variant="secondary">
              Search
            </Button>
          </form>
        </div>
        <div className="mt-4 grid gap-2 border-t border-border-subtle pt-4 sm:flex sm:items-end">
          <form className={`${formRowClass} sm:w-full sm:max-w-sm`} method="get">
            <label className="min-w-0 text-sm text-text-body">
              Branch
              <StudioSelect className={inputClass} defaultValue={branch.id} name="branch">
                {workingBranches.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} · {item.city}
                  </option>
                ))}
              </StudioSelect>
            </label>
            <Button size="touch" type="submit" variant="ghost">
              Switch
            </Button>
          </form>
          <Link
            className={buttonVariants({
              variant: 'ghost',
              size: 'touch',
              className: 'justify-self-start',
            })}
            href={`/pharmacy/inventory?branch=${encodeURIComponent(branch.id)}`}
          >
            Back to inventory
          </Link>
        </div>
      </SectionCard>

      {failure ? (
        <div
          className="rounded-[var(--radius-sm)] border border-destructive bg-destructive-background p-3 text-sm text-destructive-foreground"
          role="alert"
        >
          {failure}
        </div>
      ) : sheet ? (
        <ShelfLabelPrintPanel key={JSON.stringify(source)} rows={sheet.rows} title={sheet.title} />
      ) : (
        <SectionCard title="Nothing selected yet">
          <p className="rounded-[var(--radius-sm)] bg-surface-sunken p-5 text-sm text-text-muted">
            Choose a delivery receipt to print one label per pack received, or search for a
            medicine.
          </p>
        </SectionCard>
      )}
    </div>
  );
}
