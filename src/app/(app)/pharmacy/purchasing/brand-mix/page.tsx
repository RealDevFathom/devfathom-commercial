import type { Metadata } from 'next';
import Link from 'next/link';
import { TRPCError } from '@trpc/server';

import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { hasModule } from '@/lib/entitlements';
import { branchReach, SWITCHED_PATH_REACH } from '@/lib/pharmacy/branch-admission';
import { BRAND_MIX_MODULE, readBrandMixAccess } from '@/lib/pharmacy/brand-mix-access';
import type { BrandMixOption, BrandMixSuggestion } from '@/lib/pharmacy/substitute-finder';
import { pharmacySalesRouter } from '@/server/routers/pharmacy-sales';
import {
  BranchPicker,
  ChooseBranchState,
  NoBranchState,
  resolveBranch,
  UnassignedBranchState,
} from '../_components/branch-scope';
import { PurchasingHeader, PurchasingTabs } from '../_components/console-chrome';
import {
  bps,
  money,
  param,
  PURCHASING_ROUTE,
  tenantContext,
  type SearchQuery,
} from '../_lib/console';
import type { BranchOption } from '../_lib/types';

export const metadata: Metadata = { title: 'Brand mix · Pharmacy purchasing' };

const ROUTE = `${PURCHASING_ROUTE}/brand-mix`;
const HEADING = 'Brand mix';
const DESCRIPTION =
  'Medicines with the same salt and strength, and which brand earns you more. Use it to decide what to buy more of.';
const SURFACE = 'Brand mix';

/** What each brand earns per single unit, as a fraction, so packs of different sizes compare fairly. */
function earnsPerUnit(brand: BrandMixOption) {
  return { top: brand.packMarginMinor, bottom: brand.unitsPerPack };
}

/** How much more the leading brand earns than `other`, for one pack of the leading brand. */
function extraPerLeaderPack(leader: BrandMixOption, other: BrandMixOption) {
  const a = earnsPerUnit(leader);
  const b = earnsPerUnit(other);
  return Math.round(a.top - (b.top * a.bottom) / b.bottom);
}

function NoAccess({ licensed }: { licensed: boolean }) {
  return (
    <div className="min-w-0 space-y-6">
      <PurchasingHeader heading={HEADING} description={DESCRIPTION} />
      <SectionCard
        title={licensed ? 'You do not have access to brand mix' : 'Brand mix is not available'}
        titleLevel={2}
      >
        <p className="text-sm text-text-muted">
          {licensed
            ? 'Brand mix shows what each brand earns, so it is only for pharmacists, buyers and managers. Ask a workspace administrator to add the permission to your role.'
            : 'Your workspace plan does not include the pharmacy counter, so brand mix is not available. A workspace administrator can add it to the plan.'}
        </p>
        <p className="mt-3 text-sm text-text-muted">Nothing has been changed.</p>
      </SectionCard>
    </div>
  );
}

function Frame({
  children,
  branches,
  selected,
}: {
  children: React.ReactNode;
  branches?: BranchOption[];
  selected?: string;
}) {
  return (
    <div className="min-w-0 space-y-6">
      <PurchasingHeader heading={HEADING} description={DESCRIPTION} />
      <PurchasingTabs active={ROUTE} brandMix />
      {branches ? <BranchPicker branches={branches} route={ROUTE} selected={selected} /> : null}
      <p
        className="rounded-[var(--radius-sm)] border border-border-default bg-surface-sunken p-3 text-sm text-text-body"
        role="note"
      >
        This is advice only. It does not change any order, price or stock. A pharmacist decides
        whether one brand may be swapped for another for a patient.
      </p>
      {children}
    </div>
  );
}

function Group({ group }: { group: BrandMixSuggestion }) {
  const leader = group.brands[0]!;
  const lower = new Set(group.lowerMarginMedicineIds);
  const title = [group.strength, group.dosageForm, group.route].filter(Boolean).join(' · ');
  const regionLabel = `Brands of ${title}, by what they earn`;
  return (
    <SectionCard title={title} titleLevel={2}>
      <ul className="mb-4 space-y-1 text-sm text-text-body">
        {group.brands
          .filter((brand) => lower.has(brand.medicineId))
          .map((brand) => (
            <li key={brand.medicineId}>
              {leader.displayName} earns {money(extraPerLeaderPack(leader, brand))} more per pack
              than {brand.displayName}.
            </li>
          ))}
      </ul>
      <Table
        containerProps={{
          role: 'region',
          'aria-label': regionLabel,
          tabIndex: 0,
          className:
            'overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        }}
      >
        <caption className="sr-only">Brands of {title}, the one that earns most first</caption>
        <TableHeader>
          <TableRow>
            <TableHead>Brand</TableHead>
            <TableHead numeric>In stock</TableHead>
            <TableHead numeric>Pack size</TableHead>
            <TableHead numeric>Earns per pack</TableHead>
            <TableHead numeric>Share of price</TableHead>
            <TableHead>Note</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {group.brands.map((brand, index) => (
            <TableRow key={brand.medicineId}>
              <TableCell className="font-medium">{brand.displayName}</TableCell>
              <TableCell numeric>{brand.availableCanonicalUnits.toLocaleString('en-PK')}</TableCell>
              <TableCell numeric>{brand.unitsPerPack.toLocaleString('en-PK')}</TableCell>
              <TableCell numeric className="whitespace-nowrap">
                {money(brand.packMarginMinor)}
              </TableCell>
              <TableCell numeric>{bps(brand.marginBasisPoints)}</TableCell>
              <TableCell>
                {index === 0 ? (
                  <StatusPill status="Earns more per pack" tone="success" />
                ) : lower.has(brand.medicineId) ? (
                  <StatusPill status="Earns less per pack" tone="neutral" />
                ) : null}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="mt-3 text-xs text-text-muted">
        Brands are compared per unit, so packs of different sizes are fair to compare. Stock is in
        single units.
      </p>
    </SectionCard>
  );
}

/**
 * #745 — the purchasing view of same-salt brands: which brand earns more per unit, and the mix
 * to lean towards. It only reads `pharmacySales.higherMarginBrandMix`; it creates and edits
 * nothing, and the procedure keeps its own permission and branch checks.
 */
export default async function PharmacyBrandMixPage({
  searchParams,
}: {
  searchParams: Promise<SearchQuery>;
}) {
  const query = await searchParams;
  const ctx = await tenantContext();
  if (!ctx?.session?.user) return <NoAccess licensed={false} />;
  if (!hasModule(ctx.entitlements, BRAND_MIX_MODULE)) return <NoAccess licensed={false} />;
  if (!(await readBrandMixAccess(ctx))) return <NoAccess licensed />;

  const organizationId = ctx.entitlements.organizationId;
  let branches: BranchOption[];
  try {
    const reach = await branchReach(
      ctx.db,
      { organizationId, actorId: ctx.session.user.id },
      undefined,
      SWITCHED_PATH_REACH
    );
    const rows = await ctx.db.pharmacyBranch.findMany({
      where: { organizationId, active: true, id: { in: reach.branchIds } },
      select: { id: true, code: true, name: true, city: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    branches = rows.map((row) => ({ ...row, defaultStockLocationId: null }));
  } catch {
    return (
      <Frame>
        <LoadFailure retryHref={ROUTE} />
      </Frame>
    );
  }

  const anyActive =
    branches.length > 0 ||
    (await ctx.db.pharmacyBranch.count({ where: { organizationId, active: true } })) > 0;
  const scope = resolveBranch(branches, param(query, 'branch'));
  if (scope.kind === 'none') {
    return (
      <Frame>
        {anyActive ? (
          <UnassignedBranchState surface={SURFACE} />
        ) : (
          <NoBranchState surface={SURFACE} />
        )}
      </Frame>
    );
  }
  if (scope.kind === 'unchosen') {
    return (
      <Frame>
        <ChooseBranchState
          branches={scope.branches}
          route={ROUTE}
          surface={SURFACE}
          detail={`Brand mix works on one branch’s stock at a time, and this workspace has ${scope.branches.length}. Pick a branch to see which brands earn more there.`}
        />
      </Frame>
    );
  }

  let groups: BrandMixSuggestion[];
  try {
    groups = await pharmacySalesRouter
      .createCaller(ctx)
      .higherMarginBrandMix({ branchId: scope.branch.id });
  } catch (error) {
    if (error instanceof TRPCError && (error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED'))
      return <NoAccess licensed />;
    return (
      <Frame branches={scope.branches} selected={scope.branch.id}>
        <LoadFailure retryHref={`${ROUTE}?branch=${encodeURIComponent(scope.branch.id)}`} />
      </Frame>
    );
  }

  return (
    <Frame branches={scope.branches} selected={scope.branch.id}>
      {groups.length === 0 ? (
        <SectionCard title="Nothing to suggest right now" titleLevel={2}>
          <p className="text-sm text-text-muted">
            Brand mix looks for medicines with the same salt and strength that you stock under two
            or more brands, where one brand earns more. At {scope.branch.name} there are none right
            now.
          </p>
        </SectionCard>
      ) : (
        groups.map((group) => (
          <Group
            group={group}
            key={`${group.strength}|${group.dosageForm ?? ''}|${group.route ?? ''}`}
          />
        ))
      )}
    </Frame>
  );
}

function LoadFailure({ retryHref }: { retryHref: string }) {
  return (
    <SectionCard title="Brand mix could not load" titleLevel={2}>
      <p className="text-sm text-text-muted">
        Something went wrong while reading your stock. Nothing was changed.
      </p>
      <Link
        className="mt-4 inline-flex min-h-11 items-center rounded-[var(--radius-sm)] border border-border-default px-4 text-sm font-medium text-text-strong hover:bg-muted focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-2"
        href={retryHref}
      >
        Try again
      </Link>
    </SectionCard>
  );
}
