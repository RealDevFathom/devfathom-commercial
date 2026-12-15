'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select-field';
import { SHOP_SCREEN_COPY } from '@/lib/pharmacy/plain-language';
import { trpc } from '@/lib/trpc';

const labels = SHOP_SCREEN_COPY.reports;
const fieldClass =
  'mt-1 min-h-11 w-full rounded-md border border-input bg-surface-raised px-2.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function ReportPicker({
  dimension,
  branch,
  initialId,
  enabled,
}: {
  dimension: 'ingredient' | 'batch';
  branch: string;
  initialId?: string;
  enabled: boolean;
}) {
  const [selected, setSelected] = useState(initialId ?? '');
  const [term, setTerm] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearch(term.trim()), 300);
    return () => clearTimeout(timer);
  }, [term]);

  const lookup = trpc.pharmacyReports.filterOptions.useQuery(
    { dimension, branchId: branch || undefined, search, selectedId: selected || undefined },
    { enabled, retry: false }
  );
  const ingredient = dimension === 'ingredient';
  const plural = ingredient ? 'ingredients' : 'batches';
  const id = 'report-' + dimension;
  const pending = enabled && (term.trim() !== search || lookup.isPending);
  const results = enabled && !lookup.isError && !pending ? lookup.data : undefined;
  const options = results?.options ?? [];
  const message = !enabled
    ? 'Choose an available branch to search.'
    : pending
      ? 'Searching…'
      : lookup.isError
        ? 'Names could not load. Try searching again.'
        : results?.more
          ? 'More matches available. Type more to narrow the list.'
          : !results?.hasMatches
            ? `No matching ${plural}.`
            : '';

  return (
    <div className="min-w-0 text-sm text-text-body">
      <label htmlFor={id} className="block">
        {ingredient ? labels.ingredientFilter : labels.batchFilter}
      </label>
      <Input
        type="search"
        aria-label={`Search ${plural}`}
        aria-describedby={id + '-status'}
        autoComplete="off"
        className="mt-1 min-h-11"
        disabled={!enabled}
        maxLength={100}
        placeholder={ingredient ? 'Ingredient name' : 'Medicine name or batch number'}
        value={term}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            setSearch(term.trim());
          }
        }}
        onChange={(event) => setTerm(event.target.value)}
      />
      <SelectField
        id={id}
        name={dimension}
        wrapLabels
        className={fieldClass}
        value={selected}
        aria-describedby={id + '-status'}
        onChange={(event) => setSelected(event.target.value)}
      >
        <option value="">{ingredient ? 'All ingredients' : 'All batches'}</option>
        {selected && !options.some((item) => item.id === selected) && (
          <option value={selected}>
            {pending ? `Loading selected ${dimension}…` : `Selected ${dimension} unavailable`}
          </option>
        )}
        {options.map(({ id, label }) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
      </SelectField>
      <span id={id + '-status'} role="status" className="block text-text-muted">
        {message}
      </span>
    </div>
  );
}

/** Search the branch chosen in the form even before the next GET applies the filters. */
export function ReportStockFilters({
  branches,
  branch,
  ingredient,
  batch,
  children,
}: {
  branches: { id: string; name: string }[];
  branch?: string;
  ingredient?: string;
  batch?: string;
  children: ReactNode;
}) {
  const [selectedBranch, setSelectedBranch] = useState(branch ?? '');
  const enabled =
    branches.length > 0 && (!selectedBranch || branches.some(({ id }) => id === selectedBranch));
  return (
    <>
      <label className="text-sm text-text-body">
        {labels.branch}
        <SelectField
          className={fieldClass}
          name="branch"
          value={selectedBranch}
          onChange={(event) => setSelectedBranch(event.target.value)}
        >
          <option value="">{labels.allAvailable}</option>
          {branches.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </SelectField>
      </label>
      {children}
      <ReportPicker
        dimension="ingredient"
        branch={selectedBranch}
        initialId={ingredient}
        enabled={enabled}
      />
      <ReportPicker dimension="batch" branch={selectedBranch} initialId={batch} enabled={enabled} />
    </>
  );
}
