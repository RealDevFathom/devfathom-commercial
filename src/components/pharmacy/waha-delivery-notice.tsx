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
      return [];
    // Staff receive a business-level delivery notice. Credentials and recipient details stay private.
    const results = await ctx.db.$queryRaw<
      {
        outcome: string | null;
        receiptNumber: number | null;
        saleId: string | null;
        branchId: string | null;
      }[]
    >`
    WITH session AS (
      SELECT "organizationId", "restrictionCode", status, "perDay" FROM pharmacy_waha_sessions
      WHERE "organizationId"=${org.id}
    ), latest_attempt AS (
      SELECT a.outcome FROM pharmacy_waha_attempts a JOIN session s USING ("organizationId")
      WHERE a."createdAt">now()-interval '24 hours' AND a.outcome IN ('NOT_ON_WHATSAPP','UNAVAILABLE','UNKNOWN')
      ORDER BY a."createdAt" DESC LIMIT 1
    )
    SELECT outcome, NULL::integer AS "receiptNumber", NULL::text AS "saleId", NULL::text AS "branchId" FROM latest_attempt
    UNION
    SELECT CASE WHEN s."restrictionCode" IS NOT NULL THEN 'RESTRICTED'
      WHEN s.status IN ('STOPPED','FAILED','DISCONNECTED') THEN 'DISCONNECTED'
      WHEN s."perDay"=0 THEN 'OWNER_PAUSED' END, NULL::integer, NULL::text, NULL::text FROM session s
    UNION
    SELECT CASE
      WHEN log.kind='RECEIPT_LINK' AND (log.error='WAHA_RECEIPT_EXPIRED' OR
        log."createdAt"<=now()-interval '10 minutes') THEN 'WAHA_RECEIPT_EXPIRED'
      WHEN log.status='DEFERRED' AND log.kind<>'RECEIPT_LINK'
        AND log."createdAt"<=now()-interval '24 hours' THEN 'WAHA_DEFERRED_EXPIRED'
      ELSE log.error END, sale."receiptNumber",sale.id,sale."branchId"
    FROM pharmacy_message_logs log JOIN session s USING ("organizationId")
    LEFT JOIN pharmacy_sales sale ON sale."organizationId"=log."organizationId"
      AND sale."branchId"=log."branchId" AND log.kind='RECEIPT_LINK'
      AND sale.id=substring(log."dedupeKey" from '^receipt-link:(.+):[0-9]{4}-[0-9]{2}-[0-9]{2}$')
    WHERE log.status='DEFERRED' OR
      (log.status='IGNORED' AND log.error='OPTED_OUT_BEFORE_SEND'
        AND log.channel='WHATSAPP' AND log."updatedAt">now()-interval '1 day') OR
      (log.status='EXPIRED' AND log."updatedAt">now()-interval '1 day') OR
      (log.error='WAHA_RECEIPT_EXPIRED' AND log."createdAt">now()-interval '1 day')`;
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
