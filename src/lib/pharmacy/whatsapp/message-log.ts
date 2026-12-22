import 'server-only';

import { lockCustomerConsent } from '@/lib/pharmacy/consent-writer';
import { withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';

import { WahaDeferredClaimLost, WahaHold, WahaOptedOut, WahaStaleDelivery } from './waha-hold';
import { smsLanguage } from '../sms/messages';
import { SmsProviderError } from '../sms/provider';
import {
  WhatsAppProviderError,
  type WhatsAppSendResult,
  type WhatsAppTemplateLanguage,
} from './provider';

// PENDING alone is ambiguous (a crashed sender, an old row, an unknown outcome). Only a fresh,
// unattempted reservation carries this marker. It is consumed by a committed compare-and-set
// immediately BEFORE the provider is called, and is never expired or reset.
const SEND_RESERVED = 'SEND_RESERVED';
const UNKNOWN_PROVIDER_OUTCOME = 'UNKNOWN_PROVIDER_OUTCOME';
// A definitive rejection means the provider took nothing, so one more attempt is safe.
const DEFINITIVE_FAILURE_REASONS = ['NOT_CONFIGURED', 'TEMPLATE_NOT_CONFIGURED', 'SEND_FAILED'];

/** DUPLICATE: this message was already sent, is being sent, or may have been sent. Not an error. */
export type SendOutcome = 'SENT' | 'PREPARED' | 'UNKNOWN' | 'FAILED' | 'DUPLICATE' | 'DEFERRED';

export type MessageLogKind =
  | 'REFILL_REMINDER'
  | 'KHATA_REMINDER'
  | 'BACK_IN_STOCK'
  | 'ORDER_READY'
  | 'ORDER_REQUEST'
  | 'ORDER_CONFIRMATION'
  | 'ORDER_FALLBACK'
  | 'OPT_OUT'
  | 'OPT_IN'
  | 'CONSENT_ACK'
  | 'RECEIPT_LINK';

export type MessageLogEntry = {
  organizationId: string;
  /** Defaults to WHATSAPP; SMS is the DEV-87 utility fallback channel. */
  channel?: 'WHATSAPP' | 'SMS';
  kind: MessageLogKind;
  dedupeKey: string;
  customerDayKey?: string;
  branchId?: string | null;
  customerId?: string | null;
  patientId?: string | null;
  phoneLast4?: string | null;
  templateName?: string | null;
  refillCaptureId?: string | null;
  orderId?: string | null;
  dueDate?: string | null;
};

/**
 * Claims `dedupeKey` for the organization. Returns the new log id, or null when
 * the key was already claimed (a duplicate reminder run or webhook retry).
 */
type MessageLogClaim = MessageLogEntry & {
  ownerRequestedKhata?: boolean;
  direction: 'OUTBOUND' | 'INBOUND';
  status: 'PENDING' | 'RECEIVED';
  providerMessageId?: string;
};

/** Reuse the caller's transaction when a claim must commit with its effect. */
export async function claimMessageLogInTransaction(db: ScopedDb, entry: MessageLogClaim) {
  const created = await db.pharmacyMessageLog.createManyAndReturn({
    data: [entry.direction === 'OUTBOUND' ? { ...entry, error: SEND_RESERVED } : entry],
    skipDuplicates: true,
    select: { id: true },
  });
  return created[0]?.id ?? null;
}

/** Marks a row that only holds another key format's claim; it records no message. */
export const DEDUPE_ALIAS_ERROR = 'DEDUPE_ALIAS';

/**
 * Other key formats that name the same message, e.g. the key an older deploy
 * still computes while two versions run side by side. A taken alias blocks the
 * claim only when its row was created at or after `since` (this period); an
 * older row holds it for an earlier period and already blocks the older format.
 */
export type MessageLogAliases = { dedupeKeys: string[]; since: Date };

/**
 * Claims `entry.dedupeKey` and its alias keys in the caller's transaction, all
 * or none: each alias gets a placeholder row (IGNORED, DEDUPE_ALIAS) that commits
 * with the claim. A worker claiming any of the keys first, in either format,
 * blocks the other, since the unique key makes a concurrent insert wait for this
 * transaction. Returns the claim's log id, or null when any key was taken.
 */
export async function claimMessageLogWithAliasesInTransaction(
  db: ScopedDb,
  entry: MessageLogClaim,
  aliases: MessageLogAliases | null
) {
  const aliasKeys = [...new Set(aliases?.dedupeKeys ?? [])].filter(
    (key) => key !== entry.dedupeKey
  );
  const logId = await claimMessageLogInTransaction(db, entry);
  if (!logId || !aliases || aliasKeys.length === 0) return logId;
  const held = await db.pharmacyMessageLog.createManyAndReturn({
    data: aliasKeys.map((dedupeKey) => ({
      organizationId: entry.organizationId,
      channel: entry.channel,
      direction: entry.direction,
      kind: entry.kind,
      status: 'IGNORED',
      error: DEDUPE_ALIAS_ERROR,
      dedupeKey,
      branchId: entry.branchId,
    })),
    skipDuplicates: true,
    select: { id: true, dedupeKey: true },
  });
  const taken = aliasKeys.filter((key) => !held.some((row) => row.dedupeKey === key));
  if (taken.length === 0) return logId;
  const blocking = await db.pharmacyMessageLog.findFirst({
    where: {
      organizationId: entry.organizationId,
      dedupeKey: { in: taken },
      createdAt: { gte: aliases.since },
    },
    select: { id: true },
  });
  if (!blocking) return logId;
  // Another worker claimed this message under an alias first: claim nothing.
  await db.pharmacyMessageLog.deleteMany({
    where: {
      organizationId: entry.organizationId,
      id: { in: [logId, ...held.map((row) => row.id)] },
    },
  });
  return null;
}

export async function claimMessageLog(entry: MessageLogClaim): Promise<string | null> {
  return withTenantDb(entry.organizationId, (db) => claimMessageLogInTransaction(db, entry));
}

export async function updateMessageLog(
  organizationId: string,
  id: string,
  data: {
    status?: 'PENDING' | 'SENT' | 'FAILED' | 'IGNORED' | 'CANCELLED_STALE';
    providerMessageId?: string;
    error?: string | null;
    customerId?: string;
    orderId?: string;
    branchId?: string;
  }
) {
  await withTenantDb(organizationId, (db) => db.pharmacyMessageLog.update({ where: { id }, data }));
}

/**
 * At-most-once outbound send: the dedupe key is claimed before the provider is
 * called, so a crash between claim and send never produces a duplicate message.
 */
export async function sendAndLog(
  entry: MessageLogEntry,
  send: () => Promise<WhatsAppSendResult>
): Promise<SendOutcome> {
  const logId = await claimMessageLog({ ...entry, direction: 'OUTBOUND', status: 'PENDING' });
  if (!logId) return 'DUPLICATE';
  return sendClaimedMessage(entry, logId, send);
}

/**
 * Takes the one-time right to call the provider for this log row. A single conditional update
 * that matches only an unattempted reservation, or a recorded definitive rejection, and flips it
 * to "outcome unknown". It commits before the provider is called, so of any number of concurrent
 * or repeated attempts exactly one gets a count of 1. A count of anything else means someone
 * else sent, is sending, or may have sent this message: the caller must not send.
 */
async function takeSendAuthority(entry: MessageLogEntry, logId: string): Promise<boolean> {
  const taken = await withTenantDb(entry.organizationId, (db) =>
    db.pharmacyMessageLog.updateMany({
      where: {
        id: logId,
        organizationId: entry.organizationId,
        direction: 'OUTBOUND',
        dedupeKey: entry.dedupeKey,
        OR: [
          { status: 'PENDING', error: SEND_RESERVED },
          { status: 'FAILED', error: { in: DEFINITIVE_FAILURE_REASONS } },
        ],
      },
      data: { status: 'PENDING', error: UNKNOWN_PROVIDER_OUTCOME },
    })
  );
  return taken.count === 1;
}

/**
 * Records suppression for a row this caller already holds the send authority for. Conditional on
 * the row still being in the "outcome unknown" state that authority set, so it can never
 * overwrite a row someone else has since moved on (for example to SENT).
 */
async function suppressBeforeSend(
  db: ScopedDb,
  entry: MessageLogEntry,
  logId: string,
  deferred: boolean,
  reason: 'OPTED_OUT_BEFORE_SEND' | 'LANGUAGE_CHANGED_BEFORE_SEND'
) {
  await db.pharmacyMessageLog.updateMany({
    where: {
      id: logId,
      organizationId: entry.organizationId,
      status: deferred ? 'DEFERRED' : 'PENDING',
      error: UNKNOWN_PROVIDER_OUTCOME,
    },
    data: {
      status: reason === 'OPTED_OUT_BEFORE_SEND' ? 'IGNORED' : 'CANCELLED_STALE',
      error: reason,
    },
  });
}

type ImmediateSendOutcome = SendOutcome | 'OPTED_OUT' | 'LANGUAGE_CHANGED';

/**
 * Reservation has already committed with its eligibility checks. Every caller claims the row in
 * the same request, so a row claimed by an earlier release (PENDING, no marker) is never passed
 * here and keeps its earlier behaviour: its dedupe key stays taken and nothing resends it.
 * Pass the language used to prepare an immediate Khata reminder separately from the persisted
 * claim. A queued WAHA retry instead renders fresh wording under the customer lock.
 */
export function sendClaimedMessage(
  entry: MessageLogEntry,
  logId: string,
  send: () => Promise<WhatsAppSendResult>
): Promise<SendOutcome>;
export function sendClaimedMessage(
  entry: MessageLogEntry,
  logId: string,
  send: () => Promise<WhatsAppSendResult>,
  reportOptOut: boolean
): Promise<SendOutcome | 'OPTED_OUT'>;
export function sendClaimedMessage(
  entry: MessageLogEntry,
  logId: string,
  send: () => Promise<WhatsAppSendResult>,
  reportOptOut: boolean,
  expectedKhataLanguage: WhatsAppTemplateLanguage | undefined
): Promise<ImmediateSendOutcome>;
export async function sendClaimedMessage(
  entry: MessageLogEntry,
  logId: string,
  send: () => Promise<WhatsAppSendResult>,
  reportOptOut = false,
  expectedKhataLanguage?: WhatsAppTemplateLanguage
): Promise<ImmediateSendOutcome> {
  // Taken and committed on its own connection BEFORE the consent transaction opens, so no
  // transaction ever holds a connection while waiting for a second one from the pool, and a
  // late caller can never touch a row someone else already moved on.
  if (!(await takeSendAuthority(entry, logId))) return 'DUPLICATE';
  return sendWithConsent(entry, logId, send, reportOptOut, false, expectedKhataLanguage);
}

/** A deferred attempt has its own single-use lease, distinct from an initial claim.
 * Reclaiming an expired lease is safe until the worker commits transport start.
 * guardedWahaSend consumes the lease and marks the outcome unknown before I/O.
 */
export async function sendLeasedWahaMessage(
  entry: MessageLogEntry,
  logId: string,
  lease: string,
  send: () => Promise<WhatsAppSendResult>
) {
  const taken = await withTenantDb(
    entry.organizationId,
    (db) => db.$executeRaw`
    UPDATE pharmacy_message_logs log SET error=${UNKNOWN_PROVIDER_OUTCOME}
    FROM pharmacy_waha_attempts a
    WHERE log.id=${logId} AND log."organizationId"=${entry.organizationId}
      AND log.status='DEFERRED' AND log.channel='WHATSAPP' AND log.direction='OUTBOUND'
      AND log."dedupeKey"=${entry.dedupeKey} AND log.error='WAHA_LEASED'
      AND a."organizationId"=log."organizationId" AND a."deferredLogId"=log.id
      AND a."deferredLease"=${lease}::uuid AND a."deferredLeaseUntil">now()`
  );
  if (taken !== 1) return 'DEFERRED' as const;
  return sendWithConsent(entry, logId, send, true, true);
}

type ConsentSendArgs = [
  entry: MessageLogEntry,
  logId: string,
  send: () => Promise<WhatsAppSendResult>,
  reportOptOut: boolean,
];
function sendWithConsent(
  ...args: [...ConsentSendArgs, deferred: true]
): Promise<SendOutcome | 'OPTED_OUT'>;
function sendWithConsent(
  ...args: [
    ...ConsentSendArgs,
    deferred: false,
    expectedKhataLanguage: WhatsAppTemplateLanguage | undefined,
  ]
): Promise<ImmediateSendOutcome>;
async function sendWithConsent(
  entry: MessageLogEntry,
  logId: string,
  send: () => Promise<WhatsAppSendResult>,
  reportOptOut: boolean,
  deferred: boolean,
  expectedKhataLanguage?: WhatsAppTemplateLanguage
): Promise<ImmediateSendOutcome> {
  const checkLanguage = entry.kind === 'KHATA_REMINDER' && expectedKhataLanguage !== undefined;
  // SMS utility sends recheck the customer's SMS reminder consent under the
  // same patient-then-customer lock STOP takes, so a STOP that commits after
  // the claim still wins. STOP acknowledgements must still send.
  if (entry.channel === 'SMS' && entry.kind !== 'CONSENT_ACK') {
    return withTenantDb(entry.organizationId, async (db) => {
      let eligible = false;
      let preferredLanguage: string | undefined;
      if (entry.customerId) {
        await lockCustomerConsent(db, entry.organizationId, entry.customerId);
        const customer = await db.pharmacyCustomer.findFirst({
          where: { organizationId: entry.organizationId, id: entry.customerId },
          select: {
            active: true,
            patientId: true,
            ...(checkLanguage && { preferredLanguage: true }),
          },
        });
        preferredLanguage = customer?.preferredLanguage;
        const consent = customer
          ? await db.patientConsent.findFirst({
              where: {
                organizationId: entry.organizationId,
                patientId: customer.patientId,
                purpose: 'REMINDERS',
                channel: 'SMS',
              },
              orderBy: [{ version: 'desc' }, { id: 'asc' }],
              select: { granted: true, revokedAt: true },
            })
          : null;
        eligible = Boolean(customer?.active && consent?.granted && !consent.revokedAt);
      }
      if (!eligible) {
        await suppressBeforeSend(db, entry, logId, deferred, 'OPTED_OUT_BEFORE_SEND');
        return reportOptOut ? 'OPTED_OUT' : 'PREPARED';
      }
      if (checkLanguage && smsLanguage(preferredLanguage) !== expectedKhataLanguage) {
        await suppressBeforeSend(db, entry, logId, deferred, 'LANGUAGE_CHANGED_BEFORE_SEND');
        return 'LANGUAGE_CHANGED';
      }
      return sendAndRecord(db, entry, logId, send, reportOptOut);
    });
  }

  // STOP acknowledgements must still send after the opt-out commits.
  if (
    entry.channel !== 'SMS' &&
    entry.kind !== 'CONSENT_ACK' &&
    (entry.customerId || entry.kind === 'REFILL_REMINDER' || entry.kind === 'KHATA_REMINDER')
  ) {
    return withTenantDb(entry.organizationId, async (db) => {
      let customer = null;
      if (entry.customerId) {
        // Match STOP's patient-then-customer lock order before reading consent.
        await lockCustomerConsent(db, entry.organizationId, entry.customerId);
        customer = await db.pharmacyCustomer.findFirst({
          where: { organizationId: entry.organizationId, id: entry.customerId },
          select: {
            active: true,
            whatsappOptIn: true,
            ...(checkLanguage && { preferredLanguage: true }),
          },
        });
      }
      if (!customer?.active || customer.whatsappOptIn !== true) {
        await suppressBeforeSend(db, entry, logId, deferred, 'OPTED_OUT_BEFORE_SEND');
        return reportOptOut ? 'OPTED_OUT' : 'PREPARED';
      }
      if (checkLanguage && customer.preferredLanguage !== expectedKhataLanguage) {
        await suppressBeforeSend(db, entry, logId, deferred, 'LANGUAGE_CHANGED_BEFORE_SEND');
        return 'LANGUAGE_CHANGED';
      }
      return sendAndRecord(db, entry, logId, send, reportOptOut);
    });
  }

  return sendAndRecord(null, entry, logId, send, reportOptOut);
}

async function sendAndRecord(
  db: ScopedDb | null,
  entry: MessageLogEntry,
  logId: string,
  send: () => Promise<WhatsAppSendResult>,
  reportOptOut: boolean
): Promise<SendOutcome | 'OPTED_OUT'> {
  const { organizationId } = entry;
  const update = (data: Parameters<typeof updateMessageLog>[2]) =>
    db
      ? db.pharmacyMessageLog.update({ where: { id: logId }, data }).then(() => undefined)
      : updateMessageLog(entry.organizationId, logId, data);
  let result: WhatsAppSendResult;
  try {
    result = await send();
  } catch (error) {
    if (error instanceof WahaDeferredClaimLost) return 'DEFERRED';
    if (error instanceof WahaHold) {
      const { saveWahaHold } = await import('./waha-deferred');
      return db
        ? saveWahaHold(db, organizationId, logId, error)
        : withTenantDb(organizationId, (tx) => saveWahaHold(tx, organizationId, logId, error));
    }
    if (error instanceof WahaOptedOut) {
      await update({ status: 'IGNORED', error: 'OPTED_OUT_BEFORE_SEND' });
      return reportOptOut ? 'OPTED_OUT' : 'PREPARED';
    }
    if (error instanceof WahaStaleDelivery) {
      await update({ status: 'CANCELLED_STALE', error: error.reason });
      return 'FAILED';
    }
    if (error instanceof WhatsAppProviderError && error.reason === 'WAHA_POLICY') {
      await update({ status: 'IGNORED', error: 'WAHA_POLICY' });
      return 'PREPARED';
    }
    const definitive =
      (error instanceof WhatsAppProviderError || error instanceof SmsProviderError) &&
      error.definitive;
    await update({
      status: definitive ? 'FAILED' : 'PENDING',
      // Never persist arbitrary transport errors: they can contain message/recipient data.
      error: definitive ? error.reason : UNKNOWN_PROVIDER_OUTCOME,
    });
    return definitive ? 'FAILED' : 'UNKNOWN';
  }
  const outcome =
    result.acceptedByProvider === true
      ? 'SENT'
      : result.acceptedByProvider === false
        ? 'PREPARED'
        : 'UNKNOWN';
  // Keep the provider call outside persistence error handling. A failed log
  // update after provider acceptance must not overwrite the claim as FAILED.
  await update({
    status: outcome === 'SENT' ? 'SENT' : outcome === 'PREPARED' ? 'IGNORED' : 'PENDING',
    providerMessageId: result.providerMessageId,
    ...(outcome === 'PREPARED'
      ? { error: 'MOCK_PREPARED' }
      : outcome === 'UNKNOWN'
        ? { error: UNKNOWN_PROVIDER_OUTCOME }
        : { error: null }),
  });
  return outcome;
}
