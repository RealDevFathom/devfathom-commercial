import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { readWahaDeliveryNotices } from '@/lib/pharmacy/whatsapp/waha-delivery-notices';

export async function WahaDeliveryNotice() {
  const notices = await readWahaDeliveryNotices();
  return notices.length ? (
    <div
      role="status"
      className="mb-3 space-y-1 rounded-control border border-border-subtle bg-surface-card px-4 py-3 text-sm text-text-body"
    >
      {notices.map(({ text, printHref, receiptNumber }) => (
        <p key={printHref ?? text}>
          {text}{' '}
          {printHref && (
            <Link
              prefetch={false}
              href={printHref}
              className={buttonVariants({ variant: 'link', size: 'touch' })}
            >
              Open receipt #{receiptNumber} to print
            </Link>
          )}
        </p>
      ))}
    </div>
  ) : null;
}
