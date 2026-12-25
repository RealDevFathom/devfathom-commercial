'use client';

import { Search, X } from 'lucide-react';
import { useContext, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { SelectField } from '@/components/ui/select-field';
import { trpc } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { packOptions } from '../_lib/medicine-pack-options';
import type { Notice } from '../_lib/types';
import { Field, type SelectOption } from './form-controls';
import { InvoicePackContext } from './progressive-lines';

type Pack = SelectOption & { productName?: string; brandName?: string | null; packLabel?: string };
type Props = {
  name: string;
  label: string;
  className?: string;
  notice: Notice | null;
  defaultValue?: string;
  options: Pack[];
  hasMoreMedicines?: boolean;
  initialCount: number;
};
type Page = { options: Pack[]; count: number; hasMore: boolean };
type Lookup = (term: string, offset: number) => Promise<Page>;

export function MedicinePackField(props: Props) {
  if (props.hasMoreMedicines) return <CatalogueField {...props} />;
  if (!props.options.length) {
    return (
      <div className="text-sm text-text-muted">
        {props.label} — No medicine has an effective pack level.
      </div>
    );
  }
  return <PackSearch {...props} />;
}

function CatalogueField(props: Props) {
  const { client } = trpc.useUtils();
  const lookup: Lookup = async (term, offset) => {
    const page = await client.pharmacyPurchasing.medicineOptions.query({ term, offset });
    return {
      options: packOptions(page.medicines),
      count: page.medicines.length,
      hasMore: page.hasMore,
    };
  };
  return <PackSearch {...props} lookup={lookup} />;
}

function PackSearch({
  name,
  label,
  className,
  notice,
  options,
  defaultValue,
  initialCount,
  lookup,
}: Props & { lookup?: Lookup }) {
  const proposed = useContext(InvoicePackContext);
  const native = useRef<HTMLSelectElement>(null);
  const [selection, setSelection] = useState<Pack | undefined>(() =>
    options.find((item) => item.value === defaultValue)
  );
  // Only a chosen pack is a form value. Escape or leaving the field cancels the search.
  const [draft, setDraft] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Page | null>(null);
  const [status, setStatus] = useState<'ready' | 'loading' | 'error'>('ready');
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function cancel() {
    request.current++;
    if (timer.current) clearTimeout(timer.current);
  }
  useEffect(() => cancel, []);

  function search(text: string | null, start = 0, delay = 250) {
    cancel();
    const id = request.current;
    setDraft(text);
    setOffset(start);
    setPage(null);
    setStatus('ready');
    const term = text?.trim();
    if (!term || term.length < 2) return;
    if (!lookup) {
      const query = term.toLowerCase();
      const matches = options.filter(
        (item) =>
          (item.productName ?? item.label).toLowerCase().includes(query) ||
          item.brandName?.toLowerCase().includes(query)
      );
      setPage({ options: matches, count: matches.length, hasMore: false });
      return;
    }
    setStatus('loading');
    timer.current = setTimeout(async () => {
      try {
        const matches = await lookup(term, start);
        if (request.current !== id) return;
        setPage(matches);
        setStatus('ready');
      } catch {
        if (request.current === id) setStatus('error');
      }
    }, delay);
  }

  function resetPack() {
    const select = native.current;
    if (select && (selection || select.value)) {
      select.value = '';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    search(null);
  }

  function clear() {
    resetPack();
    native.current?.focus();
  }

  // Keep the selected pack and a reviewed invoice suggestion in the native
  // form bridge even when neither is a match. Only the current results are shown.
  const choices = page?.options ?? options;
  const retained: Pack[] = [];
  for (const item of [selection, proposed]) {
    if (
      item &&
      !choices.some((row) => row.value === item.value) &&
      !retained.some((row) => row.value === item.value)
    )
      retained.push(item);
  }
  function loadPage(start: number) {
    // Keep keyboard focus on the picker when the paging button disappears.
    native.current?.focus();
    search(draft, start, 0);
  }
  const open = !!page?.options.length;
  const message =
    status === 'error'
      ? 'Could not load medicines. Your selection is unchanged.'
      : status === 'loading'
        ? 'Finding medicines…'
        : page && !page.count
          ? 'No matching medicines. Try another name.'
          : page && !open
            ? 'No effective packs on this page.'
            : draft !== null && draft.trim().length < 2
              ? 'Type at least two characters.'
              : '';

  return (
    <div
      className={cn('min-w-0 space-y-1', className)}
      onFocus={(event) => {
        if (selection && draft === null && event.target instanceof HTMLInputElement)
          event.target.select();
      }}
      onBlur={(event) => {
        if (draft !== null && !event.currentTarget.contains(event.relatedTarget)) search(null);
      }}
      onMouseDown={(event) => {
        // Safari does not focus buttons on press. Keep the search alive through the click.
        if (event.target instanceof Element && event.target.closest('button'))
          event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (!(event.target instanceof HTMLInputElement) || event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') event.preventDefault();
        if (event.key === 'Escape' && draft !== null) {
          event.preventDefault();
          search(null);
        }
      }}
    >
      <Field
        label={label}
        name={name}
        notice={notice}
        hint={
          selection &&
          (draft !== null ? (
            <span className="wrap-anywhere">Current pack · {selection.label}</span>
          ) : (
            selection.packLabel
          ))
        }
      >
        {(control) => (
          <div className="relative min-w-0 [&_input[role=combobox]]:px-10">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute top-3.5 left-3 size-4 text-text-muted"
            />
            <SelectField
              {...control}
              ref={native}
              value={selection?.value ?? ''}
              search={{
                value: draft ?? selection?.productName ?? selection?.label ?? '',
                placeholder: 'Search by name or brand',
                loading: status === 'loading',
                open,
                onChange: (text) => search(text),
                onSelect: () => search(null),
                onReset: resetPack,
              }}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setSelection([...choices, ...retained].find((item) => item.value === value));
                search(null);
              }}
            >
              <option value="">Skip this line</option>
              {choices.map((item) => (
                <option key={item.value} value={item.value} disabled={item.disabled}>
                  {item.label}
                </option>
              ))}
              {retained.map((item) => (
                <option key={item.value} value={item.value} hidden>
                  {item.label}
                </option>
              ))}
            </SelectField>
            {(selection || draft) && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute top-0 right-0 size-11"
                aria-label={`Clear ${label}`}
                onClick={clear}
              >
                <X aria-hidden="true" />
              </Button>
            )}
          </div>
        )}
      </Field>
      <span role="status" className={message ? 'block text-xs text-text-muted' : 'sr-only'}>
        {message ||
          (open
            ? `${page.options.length} matching packs. Use arrow keys and Enter to choose.`
            : '')}
      </span>
      {status === 'error' && (
        <Button type="button" size="touch" variant="outline" onClick={() => loadPage(offset)}>
          Retry
        </Button>
      )}
      {page && (page.hasMore || offset > 0) && (
        <div className="flex flex-wrap gap-2">
          {offset > 0 && (
            <Button
              type="button"
              size="touch"
              variant="outline"
              onClick={() => loadPage(Math.max(0, offset - initialCount))}
            >
              Previous medicines
            </Button>
          )}
          {page.hasMore && (
            <Button
              type="button"
              size="touch"
              variant="outline"
              onClick={() => loadPage(offset + page.count)}
            >
              Next medicines
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
