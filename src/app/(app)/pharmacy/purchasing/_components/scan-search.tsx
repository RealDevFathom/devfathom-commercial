'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { trpc } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { CONTROL } from './form-controls';

/** How long typing must pause before the product list is filtered. */
export const SCAN_SEARCH_DEBOUNCE_MS = 250;
/** Shortest typed term that lists products; a single letter matches almost everything. */
export const SCAN_SEARCH_MIN_LENGTH = 2;
const MAX_RESULTS = 8;

export type ScanSearchMedicine = { id: string; productName: string; brandName: string | null };

/** Same rule as the server's typed-name lookup: a case-insensitive substring of the name. */
export function matchScanSearch(
  medicines: readonly ScanSearchMedicine[],
  raw: string
): ScanSearchMedicine[] {
  const term = raw.trim().toLocaleLowerCase();
  if (term.length < SCAN_SEARCH_MIN_LENGTH) return [];
  return medicines
    .filter(
      (medicine) =>
        medicine.productName.toLocaleLowerCase().includes(term) ||
        (medicine.brandName?.toLocaleLowerCase().includes(term) ?? false)
    )
    .slice(0, MAX_RESULTS);
}

type ScanSearchProps = {
  defaultValue: string;
  medicines: readonly ScanSearchMedicine[];
  hasMoreMedicines?: boolean;
};

export function ScanSearch(props: ScanSearchProps) {
  return props.hasMoreMedicines ? <CatalogScanSearch {...props} /> : <ScanField {...props} />;
}

function CatalogScanSearch(props: ScanSearchProps) {
  const { client } = trpc.useUtils();
  return (
    <ScanField
      {...props}
      lookup={async (term) => {
        const result = await client.pharmacyPurchasing.medicineOptions.query({ term });
        return result.medicines;
      }}
    />
  );
}

/**
 * DEV-734: the goods-in "Scan or search" box.
 *
 * A barcode scanner types its code and presses Enter, which still submits the
 * surrounding GET form untouched. A person typing a name gets a product list
 * once typing pauses, without pressing Enter; choosing a product (arrow keys
 * then Enter, or a click) submits that product's name. Nothing is chosen until
 * the operator moves onto it, so a fast scan never lands on a suggestion.
 */
function ScanField({
  defaultValue,
  medicines,
  lookup,
}: ScanSearchProps & {
  lookup?: (term: string) => Promise<readonly ScanSearchMedicine[]>;
}) {
  const [term, setTerm] = useState(defaultValue);
  const [results, setResults] = useState<ScanSearchMedicine[]>([]);
  const [message, setMessage] = useState('');
  const [open, setOpen] = useState(false);
  const revision = useRef(0);
  const [active, setActive] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listId = useId();
  const statusId = useId();

  const listOpen = open && results.length > 0;
  const activeOption = listOpen && active >= 0 ? results[active] : undefined;

  function cancelPending() {
    // Ignore older responses even if a later scan repeats the same term.
    revision.current++;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }

  useEffect(() => cancelPending, []);

  function close() {
    cancelPending();
    setOpen(false);
    setActive(-1);
  }

  function change(next: string) {
    setTerm(next);
    close();
    setResults([]);
    setMessage('');
    const query = next.trim();
    if (query.length < SCAN_SEARCH_MIN_LENGTH || query.length > 160) return;
    // Keep recognizable linear and GS1 payloads local even if the scanner pauses.
    if (lookup && (/^\d{8,}|^\]|^\(0[012]\)/.test(query) || query.includes('\u001d'))) return;
    const current = revision.current;
    timer.current = setTimeout(async () => {
      timer.current = null;
      setOpen(true);
      if (lookup) setMessage('Searching products…');
      try {
        const candidates = lookup ? await lookup(query) : medicines;
        if (current !== revision.current) return;
        const matches = matchScanSearch(candidates, query);
        setResults(matches);
        setMessage(
          matches.length
            ? ''
            : `No product name matches “${query}”. Press Enter to look it up as a code.`
        );
      } catch {
        if (current === revision.current) {
          setMessage('Suggestions unavailable. Press Enter to look up the name or code.');
        }
      }
    }, SCAN_SEARCH_DEBOUNCE_MS);
  }

  function choose(medicine: ScanSearchMedicine) {
    close();
    setTerm(medicine.productName);
    const field = input.current;
    if (!field) return;
    field.value = medicine.productName;
    field.form?.requestSubmit();
  }

  return (
    <div
      className="relative min-w-56 flex-1"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) close();
      }}
    >
      <label className="block text-sm font-medium text-text-body" htmlFor="scan">
        Scan or search
        <input
          ref={input}
          autoComplete="off"
          autoFocus
          className={cn(CONTROL, 'mt-1')}
          id="scan"
          name="scan"
          placeholder="Scan a 2D or linear code, or type a product name"
          role="combobox"
          aria-autocomplete="list"
          aria-controls={listOpen ? listId : undefined}
          aria-expanded={listOpen}
          aria-activedescendant={activeOption ? `${listId}-${active}` : undefined}
          aria-describedby={statusId}
          value={term}
          onChange={(event) => change(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey)
              return;
            if (event.key === 'Escape') {
              if (listOpen) event.preventDefault();
              close();
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              if (!results.length) return;
              event.preventDefault();
              setOpen(true);
              setActive((index) =>
                event.key === 'ArrowDown'
                  ? (index + 1) % results.length
                  : index <= 0
                    ? results.length - 1
                    : index - 1
              );
            } else if (event.key === 'Enter') {
              if (activeOption) {
                event.preventDefault();
                choose(activeOption);
              } else {
                // A scan or a typed code: let the form submit what was typed.
                close();
              }
            }
          }}
        />
      </label>
      {listOpen ? (
        <div
          id={listId}
          role="listbox"
          aria-label="Matching products"
          className="absolute z-10 mt-1 max-h-72 w-full overflow-x-hidden overflow-y-auto rounded-[var(--radius-sm)] border border-border-default bg-surface-raised p-1 shadow-sm"
        >
          {results.map((medicine, index) => (
            <button
              key={medicine.id}
              id={`${listId}-${index}`}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={active === index}
              className={cn(
                'block min-h-11 w-full min-w-0 rounded-[var(--radius-xs)] px-3 py-2 text-left text-sm break-words text-text-strong hover:bg-surface-sunken focus-visible:outline-2 focus-visible:outline-ring',
                active === index && 'bg-surface-sunken'
              )}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActive(index)}
              onClick={() => choose(medicine)}
            >
              {medicine.productName}
              {medicine.brandName && medicine.brandName !== medicine.productName ? (
                <span className="block text-xs text-text-muted">{medicine.brandName}</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : open && message ? (
        <p
          aria-hidden="true"
          className="absolute z-10 mt-1 w-full rounded-[var(--radius-sm)] border border-border-default bg-surface-raised px-3 py-2 text-sm text-text-muted shadow-sm"
        >
          {message}
        </p>
      ) : null}
      <p id={statusId} className="sr-only" aria-live="polite">
        {open
          ? results.length
            ? `${results.length} matching products. Use the arrow keys then Enter to choose one.`
            : message
          : ''}
      </p>
    </div>
  );
}
