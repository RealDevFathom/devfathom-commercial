'use client';

import * as React from 'react';

import { useScrollOverflow } from './use-scroll-overflow';
import { cn } from '@/lib/utils';

function Table({
  className,
  containerProps,
  scrollLabel,
  ...props
}: React.ComponentProps<'table'> & {
  containerProps?: React.ComponentProps<'div'>;
  scrollLabel?: string;
}) {
  const [measure, scrolls] = useScrollOverflow<HTMLDivElement>('horizontal');
  return (
    <div
      ref={measure}
      role={scrolls && scrollLabel ? 'region' : undefined}
      aria-label={scrolls ? scrollLabel : undefined}
      tabIndex={scrolls ? 0 : undefined}
      {...containerProps}
      data-slot="table-container"
      className={cn(
        'relative w-full overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        containerProps?.className
      )}
    >
      <table
        data-slot="table"
        className={cn('w-full caption-bottom text-sm', className)}
        {...props}
      />
    </div>
  );
}

function TableHeader({ className, ...props }: React.ComponentProps<'thead'>) {
  return (
    <thead
      data-slot="table-header"
      className={cn('[&_tr]:border-b [&_tr]:border-border-subtle', className)}
      {...props}
    />
  );
}

function TableBody({ className, ...props }: React.ComponentProps<'tbody'>) {
  return (
    <tbody
      data-slot="table-body"
      className={cn('[&_tr:last-child]:border-0', className)}
      {...props}
    />
  );
}

function TableFooter({ className, ...props }: React.ComponentProps<'tfoot'>) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn('border-t bg-muted/50 font-medium [&>tr]:last:border-b-0', className)}
      {...props}
    />
  );
}

function TableRow({ className, ...props }: React.ComponentProps<'tr'>) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        'border-b border-border-subtle transition-colors hover:bg-surface-sunken has-aria-expanded:bg-surface-sunken data-[state=selected]:bg-surface-sunken',
        className
      )}
      {...props}
    />
  );
}

function TableHead({
  className,
  numeric = false,
  ...props
}: React.ComponentProps<'th'> & { numeric?: boolean }) {
  return (
    <th
      data-slot="table-head"
      data-numeric={numeric || undefined}
      className={cn(
        'h-10 px-2 text-left align-middle font-mono text-xs tracking-wide whitespace-nowrap text-text-muted uppercase [&:has([role=checkbox])]:pr-0',
        numeric && 'text-right tabular-nums',
        className
      )}
      {...props}
    />
  );
}

function TableCell({
  className,
  numeric = false,
  ...props
}: React.ComponentProps<'td'> & { numeric?: boolean }) {
  return (
    <td
      data-slot="table-cell"
      data-numeric={numeric || undefined}
      className={cn(
        'p-2 align-middle whitespace-nowrap [&:has([role=checkbox])]:pr-0',
        numeric && 'text-right tabular-nums',
        className
      )}
      {...props}
    />
  );
}

function TableCaption({ className, ...props }: React.ComponentProps<'caption'>) {
  return (
    <caption
      data-slot="table-caption"
      className={cn('mt-4 text-sm text-muted-foreground', className)}
      {...props}
    />
  );
}

export { Table, TableHeader, TableBody, TableFooter, TableHead, TableRow, TableCell, TableCaption };
