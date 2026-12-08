import * as React from 'react';

import { cn } from '@/lib/utils';

interface FilterChipItem {
  label: React.ReactNode;
  value: string;
  count?: number;
}

interface FilterChipsProps extends Omit<React.ComponentProps<'div'>, 'onChange'> {
  items: FilterChipItem[];
  /** Currently-active chip value. */
  value: string;
  /** Called with the chosen chip's value. */
  onChange: (value: string) => void;
  /**
   * `chips` (default): separate hairline chips. `segmented`: one sunken track with the active
   * option raised, for a small set of mutually exclusive views (Live | All-time sales).
   */
  variant?: 'chips' | 'segmented';
}

/**
 * FilterChips — filter row. Active chip = ink fill + paper text; inactive = hairline-bordered
 * with a muted mono count. The segmented variant raises the active option on a sunken track;
 * fill, weight and `aria-pressed` mark it, never colour alone.
 */
function FilterChips({
  items,
  value,
  onChange,
  className,
  variant = 'chips',
  ...props
}: FilterChipsProps) {
  const segmented = variant === 'segmented';
  return (
    <div
      data-slot="filter-chips"
      data-variant={variant}
      className={cn(
        segmented
          ? 'inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-border-subtle bg-surface-sunken p-0.5'
          : 'flex flex-wrap items-center gap-2',
        className
      )}
      {...props}
    >
      {items.map((item) => {
        const active = item.value === value;
        return (
          <button
            key={item.value}
            type="button"
            data-active={active || undefined}
            aria-pressed={active}
            onClick={() => onChange(item.value)}
            className={cn(
              'inline-flex items-center gap-1.5 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50',
              segmented
                ? cn(
                    'min-h-11 rounded-lg px-4',
                    active
                      ? 'bg-surface-card font-semibold text-text-strong shadow-xs'
                      : 'text-text-muted hover:text-text-strong active:bg-surface-card/60'
                  )
                : cn(
                    'rounded-md px-3 py-1.5',
                    active
                      ? 'bg-primary text-primary-foreground'
                      : 'border border-border text-text-body hover:bg-muted'
                  )
            )}
          >
            <span>{item.label}</span>
            {item.count != null ? (
              <span
                className={cn(
                  'font-mono text-xs tabular-nums',
                  active && !segmented ? 'text-primary-foreground/70' : 'text-text-muted'
                )}
              >
                {item.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export { FilterChips };
export type { FilterChipsProps, FilterChipItem };
