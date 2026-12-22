import 'server-only';
import { WhatsAppProviderError } from './provider';
import type { WahaContent } from './waha-client';

export const WAHA_NOTICE_MAX_WAIT_MS = 86_400_000;
export const WAHA_RECEIPT_MAX_WAIT_MS = 10 * 60_000;

export type WahaHoldReason =
  | 'WAHA_QUIET_HOURS'
  | 'WAHA_MINUTE_CAP'
  | 'WAHA_CUSTOMER_PRIORITY'
  | 'WAHA_DAILY_CAP'
  | 'WAHA_FIRST_CONTACT'
  | 'WAHA_OWNER_PAUSED'
  | 'WAHA_RESTRICTED'
  | 'WAHA_WAIT_CONNECTION';

export type WahaDeferredDelivery = { to: string; purpose: string; content: WahaContent };

export class WahaHold extends WhatsAppProviderError {
  constructor(
    readonly holdReason: WahaHoldReason,
    readonly earliestSendAt: Date,
    readonly delivery: WahaDeferredDelivery
  ) {
    super('WAHA_POLICY');
    // Payload can contain a receipt link. The queue encrypts it independently of the message log.
    Object.defineProperty(this, 'delivery', { enumerable: false });
  }
}

export class WahaDeferredClaimLost extends Error {}

export class WahaStaleDelivery extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export class WahaOptedOut extends Error {}
