import { unstable_rethrow } from 'next/navigation';
import { createTRPCContext } from '@/server/trpc';
import { hasModule } from '@/lib/entitlements';
import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { deliveryNotice } from '@/lib/pharmacy/whatsapp/waha-staff-notice';

async function readNotices() {
  try {
    const ctx = await createTRPCContext();
    const org = ctx.organization;
    if (
      !org ||
      ctx.session?.user?.organizationId !== org.id ||
      org.vertical !== 'PHARMACY' ||
      org.isDemo ||
      !hasModule(ctx.entitlements, 'pharmacy-core')
    )
      return results.flatMap(({ outcome, receiptNumber, saleId, branchId }) => {
        const text = deliveryNotice(outcome, { receiptNumber });
        if (!text) return [];
        const printHref =
          outcome === 'WAHA_RECEIPT_EXPIRED' && receiptNumber != null && saleId && branchId
            ? '/pharmacy/counter?' + new URLSearchParams({ orderSaleId: saleId, branchId })
            : null;
        return [{ text, printHref, receiptNumber }];
      });
  } catch (error) {
    unstable_rethrow(error);
    return [];
  }
}

export async function WahaDeliveryNotice() {
  const notices = await readNotices();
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
