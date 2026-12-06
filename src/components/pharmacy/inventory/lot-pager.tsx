import Link from 'next/link';

const linkClass =
  'inline-flex min-h-11 items-center rounded-sm underline hover:text-text-strong focus-visible:outline-2 focus-visible:outline-ring';

/**
 * Previous / "Page N of M" / Next links for a server-paged inventory list. The same numbered
 * pager the loyalty ledger uses; the page number lives in the URL. Renders nothing for one page.
 */
export function LotPager({
  label,
  page,
  pageCount,
  total,
  hrefFor,
}: {
  label: string;
  page: number;
  pageCount: number;
  total: number;
  hrefFor: (page: number) => string;
}) {
  if (pageCount <= 1) return null;
  return (
    <nav aria-label={label} className="mt-3 flex flex-wrap items-center gap-4">
      {page > 1 ? (
        <Link className={linkClass} href={hrefFor(page - 1)}>
          Previous
        </Link>
      ) : (
        <span aria-disabled="true" className="text-text-muted">
          Previous
        </span>
      )}
      <span className="text-sm tabular-nums">
        Page {page} of {pageCount} · {total.toLocaleString()} lots
      </span>
      {page < pageCount ? (
        <Link className={linkClass} href={hrefFor(page + 1)}>
          Next
        </Link>
      ) : (
        <span aria-disabled="true" className="text-text-muted">
          Next
        </span>
      )}
    </nav>
  );
}
