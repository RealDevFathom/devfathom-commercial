'use client';

import { operationalFinanceSource } from '@/lib/module-catalog';
import Link from 'next/link';
import { useState } from 'react';
import { useEntitlements } from '@/components/entitlements-provider';
import { SectionCard } from '@/components/ui/section-card';
import { SelectField } from '@/components/ui/select-field';
import { Button } from '@/components/ui/button';
import { trpc } from '@/lib/trpc';

export function OperationalFinance() {
  const entitlements = useEntitlements();
  if (!operationalFinanceSource(entitlements)) return null;
  const { organizationId } = entitlements;
  return <BranchActivity key={organizationId} />;
}

function BranchActivity() {
  const [branchId, setBranchId] = useState<string>();
  const query = trpc.operationalFinance.summary.useQuery(
    { branchId },
    { retry: false, refetchOnMount: 'always' }
  );
  if (query.isLoading)
    return (
      <p role="status" className="text-sm text-text-muted">
        Loading branch activity…
      </p>
    );
  if (query.isError)
    return (
      <SectionCard title="Branch activity unavailable">
        <p role="alert" className="mb-3 text-sm text-text-muted">
          Check your branch access or try loading the report again.
        </p>
        <Button
          variant="outline"
          disabled={query.isFetching}
          onClick={() => (branchId ? setBranchId(undefined) : void query.refetch())}
        >
          Reload report
        </Button>
      </SectionCard>
    );
  const report = query.data;
  if (!report) return null;
  return (
    <SectionCard title="Branch activity" eyebrow={report.from + ' – ' + report.to}>
      {report.branches.length > 1 ? (
        <label className="mb-4 block max-w-sm text-sm font-medium">
          Branch
          <SelectField
            className="mt-1"
            value={report.branch.id}
            onChange={(e) => setBranchId(e.target.value)}
          >
            {report.branches.map((branch) => (
              <option key={branch.id} value={branch.id}>
                {branch.name}
              </option>
            ))}
          </SelectField>
        </label>
      ) : (
        <p className="mb-3 text-sm font-medium">{report.branch.name}</p>
      )}
      <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {report.figures.map(({ label, amount, currency }) => (
          <div key={currency + label} className="min-w-0 border-t border-border-subtle pt-2">
            <dt className="text-xs text-text-muted">{label}</dt>
            <dd className="mt-1 break-words text-lg font-semibold tabular-nums">
              {currency} {amount}
            </dd>
          </div>
        ))}
      </dl>
      <p className="mt-4 text-sm text-text-muted">
        {report.coverage} Branch figures are shown separately from workspace transactions to avoid
        counting the same activity twice.
      </p>
      <Link
        className="mt-3 inline-block text-sm font-medium underline underline-offset-4"
        href={report.href}
      >
        View source report
      </Link>
    </SectionCard>
  );
}
