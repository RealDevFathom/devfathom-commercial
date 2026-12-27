'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select-field';

import { StockLabelScanner } from './stock-label-scanner';

/** Wait this long after the last keystroke before the lists reload. */
export const LOT_SEARCH_DEBOUNCE_MS = 300;

const PAGE_KEYS = ['page', 'expiredPage', 'heldPage'];

/**
 * Search and location filter above the stock lists. The values live in the URL (`q`, `loc`), so
 * the server reads the matching page of every list; changing either returns each list to page 1.
 */
export function LotSearch({
  branchId,
  search,
  locationId,
  locations,
  inputClassName,
}: {
  branchId?: string;
  search: string;
  locationId: string;
  locations: { id: string; name: string }[];
  inputClassName: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [term, setTerm] = useState(search);
  const applied = useRef(search);
  const paramsRef = useRef(params);
  // The address of the latest navigation this component started and the URL has not shown yet.
  // A change built while it is pending starts from it, so a slower, older navigation (the
  // search) can never be built over by a newer one (the location) from a stale URL.
  const pending = useRef<string | null>(null);
  useEffect(() => {
    paramsRef.current = params;
    if (pending.current !== null && params.toString() === pending.current) pending.current = null;
  });

  const go = (change: { q?: string; loc?: string }) => {
    const next = new URLSearchParams(pending.current ?? paramsRef.current.toString());
    for (const key of PAGE_KEYS) next.delete(key);
    for (const [key, value] of Object.entries(change)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    pending.current = next.toString();
    router.replace(`${pathname}?${next}`);
  };

  useEffect(() => {
    const wanted = term.trim();
    if (wanted === applied.current) return;
    const timer = setTimeout(() => {
      applied.current = wanted;
      go({ q: wanted });
    }, LOT_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `go` reads the latest params by ref
  }, [term]);

  return (
    <>
      <form
        className="grid gap-3 sm:grid-cols-3"
        onSubmit={(event) => {
          event.preventDefault();
          applied.current = term.trim();
          go({ q: term.trim() });
        }}
        role="search"
      >
        <label className="text-sm sm:col-span-2">
          Search lots
          <Input
            autoComplete="off"
            className="mt-1"
            name="q"
            onChange={(event) => setTerm(event.target.value)}
            placeholder="Medicine, batch number or GTIN"
            type="search"
            value={term}
          />
        </label>
        <label className="text-sm">
          Location
          <SelectField
            className={inputClassName}
            name="loc"
            onChange={(event) => go({ loc: event.target.value })}
            value={locationId}
          >
            <option value="">All locations</option>
            {locations.map((location) => (
              <option key={location.id} value={location.id}>
                {location.name}
              </option>
            ))}
          </SelectField>
        </label>
      </form>
      {branchId && (
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
          <StockLabelScanner
            key={branchId}
            branchId={branchId}
            mode="search"
            onSearch={(value) => {
              applied.current = value;
              setTerm(value);
              go({ q: value });
            }}
          />
          <span className="text-sm text-text-muted">
            Read batch, expiry, MRP and GTIN from a photo.
          </span>
        </div>
      )}
    </>
  );
}
