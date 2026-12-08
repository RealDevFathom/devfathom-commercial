'use client';

import { useEffect, useId, useRef, useState } from 'react';

import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select-field';

export type LotPickerOption = { value: string; label: string };

/** Wait this long after the last keystroke before asking the server. */
export const LOT_LOOKUP_DEBOUNCE_MS = 300;

/**
 * The most matches the server returns for one search (`INVENTORY_PICKER_LIMIT`, which a
 * client file cannot import); a test keeps the two equal. Reaching it means more may exist.
 */
export const LOT_PICKER_RESULT_CAP = 20;

/**
 * A lot picker backed by the server. It opens with the lots in view; typing a medicine name or
 * batch number asks the server for up to 20 matches in the branch, so any lot is reachable
 * whatever page it sits on. The chosen option stays in the list while the term changes. The
 * lookup is a server action bound to one branch, so the browser cannot name another.
 */
export function LotPicker({
  label,
  name,
  className,
  initialOptions,
  lookup,
  searchLabel = 'Search lots',
}: {
  label: string;
  name: string;
  className: string;
  initialOptions: LotPickerOption[];
  lookup: (term: string) => Promise<LotPickerOption[]>;
  searchLabel?: string;
}) {
  const statusId = useId();
  const [term, setTerm] = useState('');
  const [found, setFound] = useState<LotPickerOption[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<LotPickerOption | null>(null);
  const latest = useRef(0);
  const lookupRef = useRef(lookup);
  useEffect(() => {
    lookupRef.current = lookup;
  });

  useEffect(() => {
    const wanted = term.trim();
    const request = ++latest.current;
    if (!wanted) return;
    const timer = setTimeout(() => {
      lookupRef
        .current(wanted)
        .then((options) => {
          if (request !== latest.current) return;
          setFound(options);
          setFailed(false);
        })
        .catch(() => {
          if (request !== latest.current) return;
          setFailed(true);
        });
    }, LOT_LOOKUP_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [term]);

  // Nothing typed: the lots in view, whatever an earlier search found.
  const results = term.trim() ? found : null;
  const shown = results ?? initialOptions;
  const options =
    selected && !shown.some((option) => option.value === selected.value)
      ? [selected, ...shown]
      : shown;
  const message =
    failed && term.trim()
      ? 'Could not search lots. Try again.'
      : results === null
        ? ''
        : results.length >= LOT_PICKER_RESULT_CAP
          ? `Showing the first ${LOT_PICKER_RESULT_CAP}. Type more to narrow.`
          : results.length
            ? `${results.length} ${results.length === 1 ? 'match' : 'matches'}`
            : 'No lots match.';

  return (
    <div className="text-sm md:col-span-2">
      <label>
        {searchLabel}
        <Input
          aria-describedby={statusId}
          autoComplete="off"
          className="mt-1"
          onChange={(event) => {
            setTerm(event.target.value);
            setFailed(false);
          }}
          placeholder="Medicine name or batch number"
          type="search"
          value={term}
        />
      </label>
      <span aria-live="polite" className="mb-1 block min-h-4 text-text-muted" id={statusId}>
        {message}
      </span>
      <label>
        {label}
        <SelectField
          className={className}
          name={name}
          onChange={(event) => {
            const option = options.find((item) => item.value === event.target.value);
            if (option) setSelected(option);
          }}
          value={selected?.value ?? options[0]?.value ?? ''}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </SelectField>
      </label>
    </div>
  );
}
