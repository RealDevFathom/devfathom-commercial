'use client';
import { useEffect, useState } from 'react';
import { optionLabel } from '@/lib/university/presentation';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select-field';
import { searchOfficeRecords } from '../actions';

type Choice = { value: string; label: string };
export function RecordPicker({
  id,
  name,
  label,
  office,
  action,
  scope,
  value,
  onChange,
  required,
  disabled,
}: {
  id: string;
  name: string;
  label: string;
  office: string;
  action: string;
  scope?: string;
  value: string;
  onChange: (value: string) => void;
  required: boolean;
  disabled: boolean;
}) {
  const [query, setQuery] = useState('');
  const [choices, setChoices] = useState<Choice[]>([]);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let current = true;
    if (query.trim().length < 2) return;
    const timer = setTimeout(async () => {
      try {
        const items = await searchOfficeRecords(office, action, name, query, scope);
        if (current) {
          setChoices(items);
          setMessage(items.length ? '' : 'No matching records.');
        }
      } catch {
        if (current) setMessage('Search failed. Edit your search to try again.');
      }
    }, 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, office, action, name, scope]);
  return (
    <div className="grid gap-2">
      <Input
        id={id}
        type="search"
        value={query}
        disabled={disabled}
        placeholder="Type at least two characters"
        onChange={(e) => {
          setQuery(e.target.value);
          onChange('');
          setChoices([]);
          setMessage(e.target.value.trim().length >= 2 ? 'Searching…' : '');
        }}
      />
      <SelectField
        aria-label={`Choose ${label.toLowerCase()}`}
        name={name}
        value={value}
        required={required}
        disabled={disabled}
        onChange={(e) => onChange(e.currentTarget.value)}
      >
        <option value="">Choose a matching record</option>
        {choices.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label.split(' · ').map(optionLabel).join(' · ')}
          </option>
        ))}
      </SelectField>
      <span role="status" className="text-sm text-text-muted">
        {message}
      </span>
    </div>
  );
}
