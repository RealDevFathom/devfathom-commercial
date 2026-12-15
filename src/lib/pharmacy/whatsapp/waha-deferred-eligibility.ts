import 'server-only';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { UtilitySmsRequest } from '../sms/fallback';
import { workspaceTimezone } from '@/lib/timezone';
import { isRestockRequestExpired, readBackInStockPolicy } from '../back-in-stock';
import { formatMinor } from '../counter-receipt';
import { blockReasonFor } from '../inventory';
import { hashHostedReceiptToken } from '../hosted-receipt';
import { khataReminderPayTo } from '../khata-reminder-settings';
import { manualPaymentSettingsSchema } from '../manual-payments';
import { refillSubscriptionReminderDue } from '../refill-subscription-rules';
import { loadStockCandidatesForRead } from '../stock-ledger';
import {
  formatKhataDueDate,
  khataReminderAmountMinor,
  khataReminderAliases,
  KhataParameterUnavailable,
  khataReminderParameters,
  readDueKhataAccounts,
  sanitizeReminderDisplayName,
} from './khata-reminders';
import type { WahaContent } from './waha-client';
import { renderWahaTemplate } from './waha-provider';
import { WahaStaleDelivery } from './waha-hold';
import { bindWhatsAppTenant, readWhatsAppConfig, WhatsAppProviderError } from './provider';

type DeferredSource = {
  id: string;
  kind: 'REFILL_REMINDER' | 'KHATA_REMINDER' | 'BACK_IN_STOCK' | 'RECEIPT_LINK';
  dedupeKey: string;
  branchId: string | null;
  customerId: string | null;
  refillCaptureId: string | null;
  ownerRequestedKhata: boolean;
};
async function checkRefill(
  db: ScopedDb,
  organizationId: string,
  branchId: string,
  source: DeferredSource,
  patientId: string,
  now: Date,
  content: WahaContent
) {
  const leadDays = readWhatsAppConfig().reminderLeadDays;
  if (source.refillCaptureId) {
    const capture = await db.pharmacyRefillReminderCapture.findFirst({
      where: {
        id: source.refillCaptureId,
        organizationId,
        branchId,
        patientId,
        channel: 'WHATSAPP',
        status: 'CAPTURED',
        fill: { reversedAt: null },
      },
      select: {
        expectedExhaustionAt: true,
        fill: { select: { dispensedAt: true, line: { select: { medicineId: true } } } },
      },
    });
    if (
      capture &&
      refillSubscriptionReminderDue({ dueAt: capture.expectedExhaustionAt }, leadDays, now)
    ) {
      const newer = await db.prescriptionFill.findFirst({
        where: {
          organizationId,
          dispensedAt: { gt: capture.fill.dispensedAt },
          reversedAt: null,
          line: { medicineId: capture.fill.line.medicineId, prescription: { patientId } },
        },
        select: { id: true },
      });
      if (!newer) return content;
    }
  } else if (source.dedupeKey.startsWith('refill-subscription:')) {
    const cycle = await db.pharmacyRefillSubscriptionCycle.findFirst({
      where: {
        id: source.dedupeKey.slice('refill-subscription:'.length),
        organizationId,
        branchId,
        status: { in: ['AWAITING_PHARMACIST', 'RESERVED'] },
        subscription: { status: 'ACTIVE', customerId: source.customerId ?? '' },
      },
      select: { dueAt: true, subscription: { select: { reminderLeadDays: true } } },
    });
    if (cycle && refillSubscriptionReminderDue(cycle, cycle.subscription.reminderLeadDays, now))
      return content;
  }
  throw new WahaStaleDelivery('WAHA_REFILL_NO_LONGER_DUE');
}

export async function refreshDeferredContent(
  db: ScopedDb,
  organizationId: string,
  source: DeferredSource,
  patientId: string,
  now: Date,
  content: WahaContent,
  prepareSms?: (request: Pick<UtilitySmsRequest, 'content' | 'aliases'>) => void
): Promise<WahaContent> {
  const branchId = source.branchId;
  if (!branchId) throw new WahaStaleDelivery('WAHA_BRANCH_NO_LONGER_AVAILABLE');
  const branch = await db.pharmacyBranch.findFirst({
    where: { id: branchId, organizationId, active: true },
    select: { manualPaymentSettings: true },
  });
  if (!branch) throw new WahaStaleDelivery('WAHA_BRANCH_NO_LONGER_AVAILABLE');
  // Each affected domain has its existing branch-scoped RLS policies.
  await db.$queryRaw`SELECT set_config('app.current_branch_id', ${branchId}, true)`;
  if (source.kind === 'REFILL_REMINDER')
    return checkRefill(db, organizationId, branchId, source, patientId, now, content);
  if (source.kind === 'RECEIPT_LINK') {
    const caption = 'text' in content ? content.text : content.caption;
    const token = /https?:\/\/[^\s/]+\/receipt\/([0-9a-hjkmnp-tv-z]{32})(?![a-z0-9])/i.exec(
      caption ?? ''
    )?.[1];
    const receipt =
      token &&
      (await db.pharmacyHostedReceipt.findFirst({
        where: {
          organizationId,
          branchId,
          customerId: source.customerId ?? '',
          tokenHash: hashHostedReceiptToken(token),
          revokedAt: null,
          expiresAt: { gt: now },
          sale: { status: 'COMPLETED' },
        },
        select: { id: true },
      }));
    if (!receipt) throw new WahaStaleDelivery('WAHA_RECEIPT_NO_LONGER_VALID');
    return content;
  }
  if (source.kind === 'BACK_IN_STOCK') {
    const notice = await db.pharmacyRestockNotification.findFirst({
      where: {
        id: source.dedupeKey.slice('back-in-stock:'.length),
        organizationId,
        branchId,
        channel: 'WHATSAPP',
        status: 'CAPTURED',
        interest: { status: 'NOTIFIED', patientId },
      },
      select: {
        inventoryLotId: true,
        interest: {
          select: { createdAt: true, demandEvent: { select: { requestedMedicineId: true } } },
        },
      },
    });
    if (!notice || isRestockRequestExpired(notice.interest.createdAt, now, readBackInStockPolicy()))
      throw new WahaStaleDelivery('WAHA_RESTOCK_NOT_OPEN');
    const medicineId =
      notice.interest.demandEvent.requestedMedicineId ??
      (
        await db.pharmacyInventoryLot.findFirst({
          where: { id: notice.inventoryLotId, organizationId, branchId },
          select: { batch: { select: { medicineId: true } } },
        })
      )?.batch.medicineId;
    const stock = medicineId
      ? await loadStockCandidatesForRead(db, { organizationId, branchId }, medicineId)
      : [];
    if (!stock.some((lot) => !blockReasonFor(lot, { organizationId, branchId, at: now })))
      throw new WahaStaleDelivery('WAHA_RESTOCK_NOT_AVAILABLE');
    return content;
  }
  const familyAccountId = /^khata:([^:]+):/.exec(source.dedupeKey)?.[1];
  const [account] = familyAccountId
    ? await readDueKhataAccounts(db, organizationId, now, 1, undefined, {
        branchId,
        familyAccountId,
        retryLogId: source.id,
        ownerRequestedKhata: source.ownerRequestedKhata,
      })
    : [];
  if (!account?.oldestOverdueAt || account.payerCustomerId !== source.customerId)
    throw new WahaStaleDelivery('WAHA_KHATA_NO_OVERDUE_BALANCE');
  const customer = await db.pharmacyCustomer.findFirst({
    where: { id: source.customerId ?? '', organizationId },
    select: { preferredLanguage: true },
  });
  const language = customer?.preferredLanguage;
  if (language !== 'en' && language !== 'ur')
    throw new WahaStaleDelivery('WAHA_KHATA_WORDING_UNAVAILABLE');
  const config = bindWhatsAppTenant(readWhatsAppConfig(), organizationId);
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { timezone: true },
  });
  const merchant = manualPaymentSettingsSchema.safeParse(branch.manualPaymentSettings ?? {});
  try {
    const zone = workspaceTimezone(org?.timezone);
    const payment = {
      balance: formatMinor(khataReminderAmountMinor(account)),
      dueDate: formatKhataDueDate(account.oldestOverdueAt, zone),
      payTo: merchant.success ? khataReminderPayTo(merchant.data) : null,
    };
    const parameters = khataReminderParameters(config, language, {
      name: sanitizeReminderDisplayName(account.displayName),
      ...payment,
    });
    prepareSms?.({
      content: { kind: 'KHATA_REMINDER', ...payment },
      aliases:
        (account.cadenceDays ?? 7) === 7
          ? khataReminderAliases(account.familyAccountId, now, zone)
          : null,
    });
    if (!parameters) throw new WahaStaleDelivery('WAHA_KHATA_WORDING_UNAVAILABLE');
    return renderWahaTemplate(config, { template: 'khataReminder', language, parameters });
  } catch (error) {
    if (error instanceof KhataParameterUnavailable || error instanceof WhatsAppProviderError)
      throw new WahaStaleDelivery('WAHA_KHATA_WORDING_UNAVAILABLE');
    throw error;
  }
}
