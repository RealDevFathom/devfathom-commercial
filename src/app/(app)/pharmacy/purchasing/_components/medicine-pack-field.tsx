'use client';

import { useContext, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { trpc } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { packOptions } from '../_lib/medicine-pack-options';
import type { Notice } from '../_lib/types';
import { CONTROL, SelectField, type SelectOption } from './form-controls';
import { InvoicePackContext } from './progressive-lines';

type Props = {
  name: string;
  label: string;
  className?: string;
  notice: Notice | null;
  defaultValue?: string;
  options: SelectOption[];
  hasMoreMedicines?: boolean;
  initialCount: number;
};

export function MedicinePackField(props: Props) {
  if (props.hasMoreMedicines) return <SearchablePackField {...props} />;
  return (
    <SelectField
      name={props.name}
      label={props.label}
      notice={props.notice}
      className={props.className}
      options={props.options}
      defaultValue={props.defaultValue}
      placeholder="Skip this line"
      emptyHint="No medicine has an effective pack level."
    />
  );
}

type Page = { options: SelectOption[]; count: number; hasMore: boolean };

function SearchablePackField({
  name,
  label,
  className,
  notice,
  options,
  defaultValue,
  initialCount,
}: Props) {
  const { client } = trpc.useUtils();
  const proposed = useContext(InvoicePackContext);
  const [selection, setSelection] = useState(() =>
    options.find((item) => item.value === defaultValue)
  );
  const [term, setTerm] = useState('');
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState<Page | null>(null);
  const [status, setStatus] = useState<'ready' | 'loading' | 'error'>('ready');
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      request.current++;
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  function lookup(text: string, start: number, delay: number) {
    const id = ++request.current;
    if (timer.current) clearTimeout(timer.current);
    setOffset(start);
    setResult(null);
    const query = text.trim();
    if (!query && start === 0) {
      setStatus('ready');
      return;
    }
    setStatus('loading');
    timer.current = setTimeout(async () => {
      try {
        const page = await client.pharmacyPurchasing.medicineOptions.query({
          term: query,
          offset: start,
        });
        if (id !== request.current) return;
        setResult({
          options: packOptions(page.medicines),
          count: page.medicines.length,
          hasMore: page.hasMore,
        });
        setStatus('ready');
      } catch {
        if (id === request.current) setStatus('error');
      }
    }, delay);
  }

  const page =
    status === 'ready' ? (result ?? { options, count: initialCount, hasMore: true }) : null;
  // Keep the actual selected record in the form even when browsing elsewhere.
  // A reviewed invoice can also name a pack outside the current search results.
  const visible = [...(page?.options ?? [])];
  for (const item of [selection, proposed]) {
    if (item && !visible.some((row) => row.value === item.value)) visible.unshift(item);
  }

  return (
    <div className={cn('min-w-0 space-y-2', className)}>
      <label className="block text-sm font-medium text-text-body">
        Search medicines
        <input
          type="search"
          aria-label={`Search medicines for ${label}`}
          autoComplete="off"
          className={cn(CONTROL, 'mt-1')}
          value={term}
          maxLength={160}
          placeholder="Product or brand name"
          onChange={(event) => {
            setTerm(event.target.value);
            lookup(event.target.value, 0, 250);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault();
          }}
        />
      </label>
      <SelectField
        name={name}
        label={label}
        notice={notice}
        options={visible}
        value={selection?.value ?? ''}
        onChange={(event) =>
          setSelection(visible.find((item) => item.value === event.target.value))
        }
        placeholder="Skip this line"
        emptyHint={null}
      />
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-text-muted" role="status">
          {status === 'error'
            ? 'Could not load medicines. Your selection is unchanged.'
            : !page
              ? 'Finding medicines…'
              : !page.count
                ? 'No matching medicines.'
                : !page.options.length
                  ? 'No effective packs on this page.'
                  : `Medicines ${offset + 1}–${offset + page.count}`}
        </span>
        {status === 'error' && (
          <Button
            type="button"
            size="touch"
            variant="outline"
            onClick={() => lookup(term, offset, 0)}
          >
            Retry
          </Button>
        )}
        {offset > 0 && (
          <Button
            type="button"
            size="touch"
            variant="outline"
            onClick={() => lookup(term, Math.max(0, offset - initialCount), 0)}
          >
            Previous medicines
          </Button>
        )}
        {page?.hasMore && (
          <Button
            type="button"
            size="touch"
            variant="outline"
            onClick={() => lookup(term, offset + page.count, 0)}
          >
            Next medicines
          </Button>
        )}
      </div>
    </div>
  );
}
