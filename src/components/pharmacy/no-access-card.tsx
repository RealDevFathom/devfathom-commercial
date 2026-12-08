import Link from 'next/link';

import { buttonVariants } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { cn } from '@/lib/utils';

/**
 * The one "this screen is not open to your role" card for pharmacy pages.
 *
 * It says what the screen is, who to ask, and gives a single way back. It never offers a
 * retry link: asking again cannot change a refusal. Every page that shows it still makes
 * its own permission check; this card only words the answer.
 */
export function NoAccessCard({
  what,
  whoToAsk = 'the owner',
  backHref = '/dashboard',
  backLabel = 'Back to dashboard',
}: {
  /** What the screen is for, in a few plain words, e.g. "Khata (who owes what)". */
  what: string;
  /** The person who can open it up. Defaults to "the owner". */
  whoToAsk?: string;
  backHref?: string;
  backLabel?: string;
}) {
  return (
    <SectionCard title="This screen is not open to your role" titleLevel={2}>
      <div data-no-access-card="" className="space-y-4">
        <p role="alert" className="text-sm text-text-muted">
          You do not have access to {what}. To get it, ask {whoToAsk}.
        </p>
        <Link
          href={backHref}
          className={cn(buttonVariants({ variant: 'secondary', size: 'touch' }), 'px-4')}
        >
          {backLabel}
        </Link>
      </div>
    </SectionCard>
  );
}
