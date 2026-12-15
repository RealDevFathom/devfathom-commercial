import 'server-only';
import { lockCustomerConsent } from '../consent-writer';
import { randomUUID } from 'node:crypto';
import { decryptSecret } from '@/lib/secret-crypto';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { pharmacyCalendarDay } from '../business-day';
import { localDateTime, shiftDay } from '../marketing-dates';
import {
  WAHA_RECEIPT_MAX_WAIT_MS,
  WahaDeferredClaimLost,
  WahaHold,
  type WahaHoldReason,
} from './waha-hold';
import { workspaceTimezone } from '@/lib/timezone';
import { isTenantLifecycleAccessible } from '@/lib/tenancy/host';
import { readTenantMedicineNames } from '../medicine-names';
import { lintWhatsAppMessage } from './compliance-linter';
import { findCustomerByWhatsApp } from './inbound';
import { WHATSAPP_REPLIES, canMessageCustomer } from './messages';
import { readPendingWahaStop, readWahaSession, wahaContactKey } from './waha-session';
import { WahaClient, WahaFailure, type WahaContent } from './waha-client';
import { isUtilityReminderQuietHour, reminderLocalHour } from './reminder-quiet-hours';
import { WhatsAppProviderError } from './provider';

export function wahaSendAllowed(input: {
  optedIn: boolean;
  quiet: boolean;
  restricted: boolean;
  portalAllowed: boolean;
  connected: boolean;
  minute: number;
  day: number;
  minuteCap: number;
  dayCap: number;
  lastCold: number | null;
  hasInbound: boolean;
  now: number;
}) {
  return (
    input.optedIn &&
    !input.quiet &&
    !input.restricted &&
    input.portalAllowed &&
    input.connected &&
    input.minute < input.minuteCap &&
    input.day < input.dayCap &&
    (input.hasInbound || input.lastCold === null || input.now - input.lastCold >= 120000)
  );
}

type DeferredClaim = { logId: string; token: string };

export async function guardedWahaSend(
  organizationId: string,
  to: string,
  purpose: string,
  content: WahaContent,
  now = new Date(),
  deferred?: DeferredClaim
) {
  if (['test', 'portalSignInCode', 'media', 'consentReply'].includes(purpose)) {
    // The normal utility flows already hold this lock in sendClaimedMessage.
    return withTenantDb(organizationId, async (db) => {
      const customer = await findCustomerByWhatsApp(db, organizationId, to);
      if (!customer) throw new WhatsAppProviderError('WAHA_POLICY');
      await lockCustomerConsent(db, organizationId, customer.id);
      return reserveAndSend(organizationId, to, purpose, content, now, deferred);
    });
  }
  return reserveAndSend(organizationId, to, purpose, content, now, deferred);
}
async function reserveAndSend(
  organizationId: string,
  to: string,
  purpose: string,
  content: WahaContent,
  now: Date,
  deferred?: DeferredClaim
) {
  const id = randomUUID();
  const reservation = await withTenantDb(organizationId, async (db) => {
    await db.$queryRaw`SELECT "organizationId" FROM pharmacy_waha_sessions WHERE "organizationId"=${organizationId} FOR NO KEY UPDATE`;
    const session = await readWahaSession(db, organizationId);
    if (deferred) {
      const [claim] = await db.$queryRaw<{ createdAt: Date }[]>`SELECT log."createdAt"
        FROM pharmacy_message_logs log JOIN pharmacy_waha_attempts a ON a."deferredLogId"=log.id
        WHERE log.id=${deferred.logId} AND log."organizationId"=${organizationId}
          AND a."organizationId"=${organizationId} AND a."deferredLease"=${deferred.token}::uuid
          AND a."deferredLeaseUntil">now()`;
      if (!claim) throw new WahaDeferredClaimLost();
      if (purpose === 'receiptLink' && +claim.createdAt + WAHA_RECEIPT_MAX_WAIT_MS <= +now)
        throw new WhatsAppProviderError('WAHA_RECEIPT_EXPIRED');
    }
    const canDefer = ['refillReminder', 'khataReminder', 'backInStock', 'receiptLink'].includes(
      purpose
    );
    const hold = (reason: WahaHoldReason, timestamp: number): never => {
      if (canDefer) throw new WahaHold(reason, new Date(timestamp), { to, purpose, content });
      throw new WhatsAppProviderError('WAHA_POLICY');
    };
    if (
      !session ||
      session.status !== 'WORKING' ||
      (session.operationUntil !== null && session.operationUntil > now) ||
      decryptSecret(session.encryptedApiKey).startsWith('unissued:')
    ) {
      if (session?.restrictionCode) throw new WhatsAppProviderError('WAHA_POLICY');
      if (canDefer && session) hold('WAHA_WAIT_CONNECTION', +now + 60_000);
      throw new WhatsAppProviderError('WAHA_DISCONNECTED');
    }
    const org = await db.organization.findUnique({
      where: { id: organizationId },
      select: { timezone: true, vertical: true, status: true, isDemo: true },
    });
    const customer = await findCustomerByWhatsApp(db, organizationId, to);
    if (
      !org ||
      org.isDemo ||
      org.vertical !== 'PHARMACY' ||
      !isTenantLifecycleAccessible(org.status) ||
      !customer
    )
      throw new WhatsAppProviderError('WAHA_POLICY');
    const hasInbound = !!(await db.pharmacyMessageLog.findFirst({
      where: { organizationId, customerId: customer.id, direction: 'INBOUND', channel: 'WHATSAPP' },
      select: { id: true },
    }));
    // Only the fixed response to the customer's own STOP can be delivered
    // after withdrawal. Neither arbitrary text nor an opt-in reply qualifies.
    const stopReply =
      purpose === 'consentReply' &&
      customer.active &&
      hasInbound &&
      'text' in content &&
      content.text === WHATSAPP_REPLIES.optedOut;
    if (
      (!canMessageCustomer(customer) && !stopReply) ||
      (purpose === 'portalSignInCode' && !session.portalCodes)
    )
      throw new WhatsAppProviderError('WAHA_POLICY');
    const wording = 'text' in content ? content.text : content.caption;
    if (
      wording &&
      lintWhatsAppMessage({
        purpose: 'UTILITY',
        template: wording,
        catalogNames: await readTenantMedicineNames(db),
      }).outcome === 'BLOCK'
    )
      throw new WhatsAppProviderError('WAHA_POLICY');
    if (session.restrictionCode) hold('WAHA_RESTRICTED', +now + 60_000);
    if (session.perDay === 0) hold('WAHA_OWNER_PAUSED', +now + 60_000);

    const timeZone = workspaceTimezone(org.timezone);
    const localHour = reminderLocalHour(now, timeZone);
    const customerRequested = purpose === 'receiptLink' || purpose === 'portalSignInCode';
    if (!customerRequested && isUtilityReminderQuietHour(localHour)) {
      const day = pharmacyCalendarDay(timeZone, now);
      const nextDay = localHour >= 22 ? shiftDay(day, 1) : day;
      hold('WAHA_QUIET_HOURS', +localDateTime(nextDay + 'T09:00', timeZone));
    }
    const minuteStart = new Date(+now - 60_000);
    const dayStart = new Date(+now - 86_400_000);
    const [usage] = await db.$queryRaw<
      { minuteSlot: Date | null; daySlot: Date | null; lastCold: Date | null }[]
    >`
      SELECT (array_agg("createdAt" ORDER BY "createdAt" DESC)
                FILTER (WHERE "createdAt">${minuteStart}::timestamptz))[${session.perMinute}::int] AS "minuteSlot",
             (array_agg("createdAt" ORDER BY "createdAt" DESC)
                FILTER (WHERE purpose NOT IN ('receiptLink','portalSignInCode')))[${session.perDay}::int] AS "daySlot",
             max("createdAt") FILTER (WHERE cold) AS "lastCold"
      FROM pharmacy_waha_attempts WHERE "organizationId"=${organizationId}
        AND "createdAt">${dayStart}::timestamptz AND "deferredLogId" IS NULL`;
    if (!customerRequested && usage.daySlot) hold('WAHA_DAILY_CAP', +usage.daySlot + 86_400_000);
    if (usage.minuteSlot) hold('WAHA_MINUTE_CAP', +usage.minuteSlot + 60_000);
    if (!hasInbound && usage.lastCold && +usage.lastCold + 120_000 > +now)
      hold('WAHA_FIRST_CONTACT', +usage.lastCold + 120_000);
    if (canDefer && !customerRequested) {
      const [waiting] = await db.$queryRaw<{ ready: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM pharmacy_message_logs
          WHERE "organizationId"=${organizationId} AND status='DEFERRED' AND kind='RECEIPT_LINK'
            AND "earliestSendAt"<=${now} AND "createdAt">${new Date(+now - WAHA_RECEIPT_MAX_WAIT_MS)}
        ) AS ready`;
      if (waiting.ready) hold('WAHA_CUSTOMER_PRIORITY', +now + 60_000);
    }
    if (deferred) {
      // Commit that transport is about to start before sending. A crashed worker
      // may retry a lease, but must never retry an ambiguous upstream delivery.
      await db.pharmacyMessageLog.update({
        where: { id: deferred.logId },
        data: { status: 'PENDING', error: 'UNKNOWN_PROVIDER_OUTCOME', earliestSendAt: null },
      });
      await db.$executeRaw`DELETE FROM pharmacy_waha_attempts WHERE "organizationId"=${organizationId}
        AND "deferredLogId"=${deferred.logId} AND "deferredLease"=${deferred.token}::uuid`;
    }
    await db.$executeRaw`INSERT INTO pharmacy_waha_attempts (id,"organizationId",cold,purpose,"createdAt") VALUES (${id}::uuid,${organizationId},${!hasInbound},${purpose},${now})`;
    return {
      session: session.sessionName,
      apiKey: decryptSecret(session.encryptedApiKey),
      encryptedWebhookSecret: session.encryptedWebhookSecret,
    };
  });
  const client = new WahaClient(reservation.session, reservation.apiKey);
  let result;
  try {
    result = await client.send(to, content, async (chatId) => {
      if (!chatId.endsWith('@lid')) return;
      const contactKey = wahaContactKey(chatId, decryptSecret(reservation.encryptedWebhookSecret));
      if (
        await withTenantDb(organizationId, (db) =>
          readPendingWahaStop(db, organizationId, contactKey)
        )
      )
        throw new WhatsAppProviderError('WAHA_POLICY');
    });
  } catch (error) {
    if (error instanceof WhatsAppProviderError) {
      await withTenantDb(
        organizationId,
        (db) => db.$executeRaw`
        UPDATE pharmacy_waha_attempts SET outcome='POLICY' WHERE id=${id}::uuid`
      );
      throw error;
    }
    const failure = error instanceof WahaFailure ? error : new WahaFailure('UNKNOWN', false);
    await withTenantDb(organizationId, async (db) => {
      if (failure.restriction)
        await db.$executeRaw`UPDATE pharmacy_waha_sessions SET "restrictionCode"=${failure.restriction} WHERE "organizationId"=${organizationId}`;
      await db.$executeRaw`UPDATE pharmacy_waha_attempts SET outcome=${failure.reason} WHERE id=${id}::uuid`;
    });
    if (failure.restriction) {
      if (['refillReminder', 'khataReminder', 'backInStock', 'receiptLink'].includes(purpose))
        throw new WahaHold('WAHA_RESTRICTED', new Date(+now + 60_000), { to, purpose, content });
      throw new WhatsAppProviderError('WAHA_POLICY');
    }
    throw new WhatsAppProviderError(
      failure.reason === 'NOT_ON_WHATSAPP' ? 'NOT_ON_WHATSAPP' : 'SEND_FAILED',
      undefined,
      failure.definitive
    );
  }
  await withTenantDb(
    organizationId,
    (db) =>
      db.$executeRaw`UPDATE pharmacy_waha_attempts SET outcome='ACCEPTED',"providerMessageId"=${result.providerMessageId} WHERE id=${id}::uuid`
  );
  return result;
}
