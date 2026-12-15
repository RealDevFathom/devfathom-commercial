import 'server-only';

import { randomUUID } from 'node:crypto';
import { decryptSecret, encryptSecret } from '@/lib/secret-crypto';
import { hasModule, resolveOrganizationEntitlements } from '@/lib/entitlements';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { normalizeWhatsAppNumber } from './messages';
import {
  WAHA_NOTICE_MAX_WAIT_MS,
  WAHA_RECEIPT_MAX_WAIT_MS,
  WahaOptedOut,
  WahaStaleDelivery,
  type WahaHold,
} from './waha-hold';
import { sendLeasedWahaMessage, type MessageLogKind } from './message-log';
import { guardedWahaSend } from './waha-policy';
import {
  emptySmsFallbackCounts,
  sendUtilitySmsFallback,
  tallySms,
  type UtilitySmsRequest,
} from '../sms/fallback';
import { createSmsProvider, readSmsConfig, smsEnabledFor } from '../sms/provider';
import { WhatsAppProviderError, readWhatsAppConfig } from './provider';
import { refreshDeferredContent } from './waha-deferred-eligibility';
import { runSenderJob } from './waha-jobs';

type DeferredKind = Extract<
  MessageLogKind,
  'REFILL_REMINDER' | 'KHATA_REMINDER' | 'BACK_IN_STOCK' | 'RECEIPT_LINK'
>;
type StoredContent =
  | { text: string }
  | { bytes: string; mime: 'application/pdf' | 'image/jpeg' | 'image/png'; caption?: string };

export async function saveWahaHold(
  db: ScopedDb,
  organizationId: string,
  logId: string,
  hold: WahaHold
) {
  const { to, purpose, content } = hold.delivery;
  if (purpose === 'receiptLink') {
    const log = await db.pharmacyMessageLog.findUniqueOrThrow({
      where: { id: logId },
      select: { createdAt: true },
    });
    if (+hold.earliestSendAt >= +log.createdAt + WAHA_RECEIPT_MAX_WAIT_MS) {
      await db.pharmacyMessageLog.update({
        where: { id: logId },
        data: { status: 'FAILED', error: 'WAHA_RECEIPT_EXPIRED', earliestSendAt: null },
      });
      return 'FAILED' as const;
    }
  }
  const sealed = encryptSecret(
    JSON.stringify({
      to,
      purpose,
      content:
        'bytes' in content
          ? { ...content, bytes: Buffer.from(content.bytes).toString('base64') }
          : content,
    })
  );
  await db.$executeRaw`INSERT INTO pharmacy_waha_attempts
    (id,"organizationId",cold,purpose,outcome,"deferredLogId","encryptedDeferredPayload")
    VALUES (${randomUUID()}::uuid,${organizationId},false,${purpose},'DEFERRED',${logId},${sealed})
    ON CONFLICT ("deferredLogId") DO UPDATE SET "encryptedDeferredPayload"=EXCLUDED."encryptedDeferredPayload",
      "deferredLease"=NULL,"deferredLeaseUntil"=NULL`;
  await db.pharmacyMessageLog.update({
    where: { id: logId },
    data: { status: 'DEFERRED', error: hold.holdReason, earliestSendAt: hold.earliestSendAt },
  });
  return 'DEFERRED' as const;
}

async function expireDeferred(organizationId: string, kinds: DeferredKind[], now: Date) {
  const receiptCutoff = new Date(+now - WAHA_RECEIPT_MAX_WAIT_MS);
  const noticeCutoff = new Date(+now - WAHA_NOTICE_MAX_WAIT_MS);
  return withTenantDb(
    organizationId,
    (db) => db.$executeRaw`
    WITH expired AS (
      UPDATE pharmacy_message_logs log
      SET status=CASE WHEN log.kind='RECEIPT_LINK' THEN 'FAILED' ELSE 'EXPIRED' END,
          error=CASE WHEN log.kind='RECEIPT_LINK' THEN 'WAHA_RECEIPT_EXPIRED' ELSE 'WAHA_DEFERRED_EXPIRED' END, "earliestSendAt"=NULL, "updatedAt"=now()
      FROM pharmacy_waha_attempts a
      WHERE log."organizationId"=${organizationId} AND log.status='DEFERRED' AND log.kind=ANY(${kinds}::text[])
        AND log."createdAt"<=CASE WHEN log.kind='RECEIPT_LINK' THEN ${receiptCutoff}::timestamp ELSE ${noticeCutoff}::timestamp END
        AND a."organizationId"=log."organizationId" AND a."deferredLogId"=log.id
        AND (a."deferredLeaseUntil" IS NULL OR a."deferredLeaseUntil"<=now())
      RETURNING log.id
    )
    DELETE FROM pharmacy_waha_attempts a USING expired
    WHERE a."organizationId"=${organizationId} AND a."deferredLogId"=expired.id`
  );
}

export async function drainWahaDeferred(
  organizationId: string,
  kinds: DeferredKind[],
  limit: number,
  fixedNow?: Date,
  connected = true
) {
  // A fixed instant is only for deterministic callers. Production work can span
  // a quiet-hours boundary or a receipt deadline, even during eligibility checks.
  const clock = () => fixedNow ?? new Date();
  const expired = await expireDeferred(organizationId, kinds, clock());
  const summary = {
    scanned: 0,
    sent: 0,
    held: 0,
    unknown: 0,
    failed: expired,
    skippedNoConsent: 0,
    sms: emptySmsFallbackCounts(),
  };
  if (!connected) return summary;
  for (let index = 0; index < limit; index++) {
    const token = randomUUID();
    const row = await withTenantDb(organizationId, async (db) => {
      await db.$queryRaw`SELECT "organizationId" FROM pharmacy_waha_sessions WHERE "organizationId"=${organizationId} FOR NO KEY UPDATE`;
      const [next] = await db.$queryRaw<
        {
          id: string;
          kind: DeferredKind;
          customerId: string | null;
          branchId: string | null;
          dedupeKey: string;
          dueDate: string | null;
          refillCaptureId: string | null;
          ownerRequestedKhata: boolean;
          encryptedDeferredPayload: string;
        }[]
      >`
        SELECT log.id,log.kind,log."customerId",log."branchId",log."dedupeKey",log."dueDate",log."refillCaptureId",log."ownerRequestedKhata",a."encryptedDeferredPayload"
        FROM pharmacy_message_logs log JOIN pharmacy_waha_attempts a
          ON a."organizationId"=log."organizationId" AND a."deferredLogId"=log.id
        WHERE log."organizationId"=${organizationId} AND log.status='DEFERRED'
          AND log.kind=ANY(${kinds}::text[]) AND log."earliestSendAt"<=${clock()}
          AND NOT EXISTS (SELECT 1 FROM pharmacy_waha_attempts running
            WHERE running."organizationId"=${organizationId} AND running."deferredLeaseUntil">now())
        ORDER BY (log.kind='RECEIPT_LINK') DESC, log."createdAt", log.id LIMIT 1 FOR UPDATE OF log SKIP LOCKED`;
      if (!next) return null;
      await db.$executeRaw`UPDATE pharmacy_waha_attempts
        SET "deferredLease"=${token}::uuid,"deferredLeaseUntil"=now()+interval '45 seconds'
        WHERE "organizationId"=${organizationId} AND "deferredLogId"=${next.id}`;
      await db.pharmacyMessageLog.update({
        where: { id: next.id },
        data: { error: 'WAHA_LEASED' },
      });
      return next;
    });
    if (!row) break;
    summary.scanned++;
    // Build the SMS from the same freshly checked evidence. Never reuse the
    // stored WhatsApp body, which can be stale and has a different template.
    const fallback: { request?: UtilitySmsRequest } = {};
    const outcome = await sendLeasedWahaMessage(
      { ...row, organizationId },
      row.id,
      token,
      async () => {
        const delivery = JSON.parse(decryptSecret(row.encryptedDeferredPayload)) as {
          to: string;
          purpose: string;
          content: StoredContent;
        };
        const savedContent =
          'bytes' in delivery.content
            ? { ...delivery.content, bytes: Buffer.from(delivery.content.bytes, 'base64') }
            : delivery.content;
        let sms: Pick<UtilitySmsRequest, 'content' | 'aliases'> | undefined =
          row.kind === 'REFILL_REMINDER' && row.dueDate
            ? { content: { kind: 'REFILL_REMINDER', dueDate: row.dueDate } }
            : undefined;
        const content = await withTenantDb(organizationId, async (db) => {
          const customer = row.customerId
            ? await db.pharmacyCustomer.findUnique({
                where: { id: row.customerId },
                select: {
                  active: true,
                  whatsappOptIn: true,
                  patientId: true,
                  patient: { select: { phone: true } },
                },
              })
            : null;
          if (
            !customer?.active ||
            !customer.whatsappOptIn ||
            normalizeWhatsAppNumber(customer.patient.phone) !== delivery.to
          )
            throw new WahaStaleDelivery('WAHA_RECIPIENT_CHANGED');
          const now = clock();
          if (row.kind === 'RECEIPT_LINK')
            return refreshDeferredContent(
              db,
              organizationId,
              row,
              customer.patientId,
              now,
              savedContent
            );
          if (
            !hasModule(
              await resolveOrganizationEntitlements(organizationId, db, now),
              'pharmacy-crm'
            )
          )
            throw new WahaStaleDelivery('WAHA_CRM_NOT_AVAILABLE');
          const consent = await db.patientConsent.findFirst({
            where: {
              organizationId,
              patientId: customer.patientId,
              purpose: 'REMINDERS',
              channel: 'WHATSAPP',
            },
            orderBy: { version: 'desc' },
          });
          if (!consent?.granted || consent.revokedAt || consent.recordedAt > now)
            throw new WahaOptedOut();
          return refreshDeferredContent(
            db,
            organizationId,
            row,
            customer.patientId,
            now,
            savedContent,
            (details) => {
              sms = details;
            }
          );
        });
        try {
          return await guardedWahaSend(
            organizationId,
            delivery.to,
            delivery.purpose,
            content,
            clock(),
            {
              logId: row.id,
              token,
            }
          );
        } catch (error) {
          if (
            sms &&
            row.customerId &&
            row.branchId &&
            error instanceof WhatsAppProviderError &&
            error.definitive &&
            (error.reason === 'NOT_ON_WHATSAPP' || error.reason === 'SEND_FAILED')
          ) {
            fallback.request = {
              ...sms,
              organizationId,
              branchId: row.branchId,
              customerId: row.customerId,
              dedupeKey: row.dedupeKey,
              refillCaptureId: row.refillCaptureId,
              dueDate: row.dueDate,
            };
          }
          throw error;
        }
      }
    );
    if (outcome === 'DEFERRED') {
      summary.held++;
      // Further candidates may be subject to the same business-wide limit.
      break;
    }
    await withTenantDb(organizationId, async (db) => {
      const cleared = await db.$executeRaw`DELETE FROM pharmacy_waha_attempts
        WHERE "organizationId"=${organizationId} AND "deferredLogId"=${row.id}
          AND "deferredLease"=${token}::uuid`;
      if (cleared)
        await db.pharmacyMessageLog.updateMany({
          where: { id: row.id, status: { not: 'DEFERRED' } },
          data: { earliestSendAt: null },
        });
    });
    // The failed WhatsApp claim must be committed before the SMS anti-nag
    // check. The existing helper rechecks consent and claims the SMS key.
    if (outcome === 'FAILED' && fallback.request) {
      const config = readSmsConfig();
      if (smsEnabledFor(config, organizationId)) {
        const result = await sendUtilitySmsFallback(
          fallback.request,
          config,
          createSmsProvider(config),
          clock()
        );
        if (result) tallySms(summary.sms, result);
      }
    }
    if (outcome === 'SENT') summary.sent++;
    else if (outcome === 'UNKNOWN') summary.unknown++;
    else if (outcome === 'OPTED_OUT') summary.skippedNoConsent++;
    else summary.failed++;
  }
  return summary;
}

export async function runDeferredSenderJob(kinds: DeferredKind[], limit: number) {
  const now = new Date();
  // Discover expired log owners independently of transport availability and the send budget.
  let cursor: string | undefined;
  let expired = 0;
  do {
    const page: { id: string }[] = await withPlatformDb((db) =>
      db.organization.findMany({
        where: {
          ...(cursor ? { id: { gt: cursor } } : {}),
          pharmacyMessageLogs: {
            some: {
              status: 'DEFERRED',
              kind: { in: kinds },
              OR: [
                {
                  kind: 'RECEIPT_LINK',
                  createdAt: { lte: new Date(+now - WAHA_RECEIPT_MAX_WAIT_MS) },
                },
                {
                  kind: { not: 'RECEIPT_LINK' },
                  createdAt: { lte: new Date(+now - WAHA_NOTICE_MAX_WAIT_MS) },
                },
              ],
            },
          },
        },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: 100,
      })
    );
    for (const org of page) expired += await expireDeferred(org.id, kinds, now);
    cursor = page.length === 100 ? page[99].id : undefined;
  } while (cursor);
  if (readWhatsAppConfig().provider !== 'waha') return null;
  const result = await runSenderJob(
    limit,
    ({ limit: batch, config, connected }) =>
      config?.organizationId
        ? drainWahaDeferred(config.organizationId, kinds, batch, undefined, connected)
        : Promise.resolve({
            scanned: 0,
            sent: 0,
            held: 0,
            unknown: 0,
            failed: 0,
            skippedNoConsent: 0,
          }),
    { deferredDue: { kinds, now } }
  );
  return { ...result, failed: Number(result.failed ?? 0) + expired };
}
