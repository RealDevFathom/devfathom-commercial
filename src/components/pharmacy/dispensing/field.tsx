import Link from 'next/link';
import type { ComponentProps, ReactNode } from 'react';

import { Button, buttonVariants } from '@/components/ui/button';

export const fieldClass =
  'min-h-11 w-full rounded-sm border border-border-default bg-surface-raised px-3 text-sm text-text-strong outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50';

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="grid content-start gap-1.5 text-sm font-medium text-text-strong">
      <span>{label}</span>
      {children}
      {hint ? <span className="text-xs font-normal text-text-muted">{hint}</span> : null}
    </label>
  );
}

export function WorkspaceState({
  title,
  children,
  tone = 'neutral',
  ...props
}: ComponentProps<'div'> & { title: string; tone?: 'neutral' | 'danger' }) {
  return (
    <div
      role={tone === 'danger' ? 'alert' : 'status'}
      className="rounded-lg border border-border-subtle bg-card p-6"
      {...props}
    >
      <h2 className="font-display text-lg font-semibold text-text-strong">{title}</h2>
      <div className="mt-2 text-sm leading-relaxed text-text-muted">{children}</div>
    </div>
  );
}

/** A refusal, as opposed to a failed load: the surface is closed to this role (#979). */
export function isAccessDenied(
  error: { data?: { code?: string } | null } | null | undefined
): boolean {
  return error?.data?.code === 'FORBIDDEN';
}

/**
 * "Not permitted" is its own state with its own next step: never a connection
 * problem to retry, and never an empty branch list (#979). One sentence for every
 * dispensing screen, with one way back to the Counter and no retry.
 */
export function AccessDeniedState({ title }: { title: string }) {
  return (
    <WorkspaceState title={title}>
      <p>This is not open to your role. Ask the owner.</p>
      <Link
        href="/pharmacy/counter"
        className={buttonVariants({ variant: 'outline', size: 'touch', className: 'mt-4' })}
      >
        Back to Counter
      </Link>
    </WorkspaceState>
  );
}

/**
 * A load that failed for a reason other than permission. The words are fixed so a raw
 * server message never reaches the screen, and the button asks the same query again.
 */
export function LoadFailedState({ title, onRetry }: { title: string; onRetry: () => void }) {
  return (
    <WorkspaceState title={title} tone="danger">
      <p>This could not be loaded. Check your connection, then try again.</p>
      <Button type="button" variant="outline" size="touch" className="mt-4" onClick={onRetry}>
        Retry
      </Button>
    </WorkspaceState>
  );
}
