import * as React from 'react';

import { cn } from '@/lib/utils';
import { Eyebrow } from '@/components/ui/eyebrow';

interface PageHeaderProps extends Omit<React.ComponentProps<'div'>, 'title'> {
  /** Mono uppercase eyebrow (e.g. "WORKSPACE" / "FIRM"). Brass by default. */
  eyebrow?: React.ReactNode;
  /** Render the eyebrow in muted slate instead of brass. */
  eyebrowMuted?: boolean;
  showMarker?: boolean;
  /** Compact headers wrap their actions alongside the title whenever space permits. */
  variant?: 'default' | 'compact';
  /** Oxanium display heading — the page title. */
  heading: React.ReactNode;
  /** Optional visual shown beside the title block (for example, an entity avatar). */
  media?: React.ReactNode;
  /** One-line muted description under the heading. */
  description?: React.ReactNode;
  /** Optional right-aligned actions slot (buttons, filters…). */
  actions?: React.ReactNode;
}

/**
 * PageHeader — the standard top-of-module header.
 * Mono eyebrow → large Oxanium heading → muted description, with an optional
 * right-aligned actions slot. Used at the top of every module page.
 */
function PageHeader({
  eyebrow,
  eyebrowMuted = false,
  showMarker = true,
  variant = 'default',
  heading,
  media,
  description,
  actions,
  className,
  ...props
}: PageHeaderProps) {
  const compact = variant === 'compact';
  return (
    <div
      data-slot="page-header"
      className={cn(
        'fieldbook-page-header flex',
        compact
          ? 'mb-4 flex-row flex-wrap items-center justify-between gap-2'
          : 'mb-10 flex-col gap-5 border-b border-border-default pb-7 2xl:flex-row 2xl:items-start 2xl:justify-between',
        className
      )}
      {...props}
    >
      <div
        className={cn(
          'flex min-w-0 items-stretch gap-4 sm:gap-5',
          compact ? 'w-auto max-w-full' : 'w-full 2xl:flex-1'
        )}
      >
        {showMarker && <span aria-hidden className="fieldbook-page-marker mt-1 shrink-0" />}
        {media != null ? <div className="shrink-0 self-start">{media}</div> : null}
        <div className={cn('min-w-0', compact ? 'space-y-1' : 'space-y-2')}>
          {eyebrow != null ? <Eyebrow accent={!eyebrowMuted}>{eyebrow}</Eyebrow> : null}
          <h1
            className={cn(
              'font-display leading-[0.98] font-semibold tracking-[-0.045em] text-text-strong',
              compact
                ? 'text-[clamp(1.45rem,2vw,1.85rem)] [@media(min-width:1280px)_and_(max-height:950px)]:text-[26px]'
                : 'text-[clamp(2.1rem,4vw,3.15rem)]'
            )}
          >
            {heading}
          </h1>
          {description != null ? (
            <p
              className={cn(
                'max-w-2xl text-text-muted',
                compact
                  ? 'text-[13px] leading-[1.4] [@media(min-width:1280px)_and_(max-height:950px)]:leading-[1.2]'
                  : 'text-[0.9375rem] leading-relaxed'
              )}
            >
              {description}
            </p>
          ) : null}
        </div>
      </div>
      {actions != null ? (
        <div
          className={cn(
            'flex min-w-0 flex-wrap items-center gap-2',
            compact ? 'w-auto max-w-full' : 'w-full 2xl:w-auto 2xl:justify-end'
          )}
        >
          {actions}
        </div>
      ) : null}
    </div>
  );
}

export { PageHeader };
export type { PageHeaderProps };
