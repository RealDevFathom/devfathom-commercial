export function deliveryNotice(
  outcome: string | null,
  options: { receiptNumber?: number | null; smsAvailable?: boolean } = {}
) {
  switch (outcome) {
    case 'NOT_ON_WHATSAPP':
      return 'A recipient is not on WhatsApp. Check the message log for an authorized SMS fallback or arrange another way to provide the receipt or reminder.';
    case 'UNAVAILABLE':
    case 'DISCONNECTED':
      return 'WhatsApp is disconnected. Sales and receipts can continue. Check the message log for any outstanding delivery.';
    case 'UNKNOWN':
      return 'A WhatsApp delivery is unconfirmed. Check the message log before trying another channel.';
    case 'WAHA_RECEIPT_EXPIRED': {
      const receipt =
        options.receiptNumber == null
          ? 'The requested receipt'
          : `Receipt #${options.receiptNumber}`;
      const alternative = options.smsAvailable
        ? ' or use the configured SMS fallback if the customer has consented'
        : '';
      return `${receipt} could not be sent on WhatsApp within 10 minutes. Choose Print receipt${alternative}.`;
    }
    case 'OPTED_OUT_BEFORE_SEND':
      return 'Not sent: customer opted out.';
    case 'WAHA_DEFERRED_EXPIRED':
      return 'A WhatsApp reminder or stock notice expired after waiting 24 hours.';
    case 'WAHA_QUIET_HOURS':
      return 'Waiting to send: outside 9 am to 10 pm.';
    case 'WAHA_CUSTOMER_PRIORITY':
      return 'Waiting to send while customer-requested receipts are delivered first.';
    case 'WAHA_MINUTE_CAP':
      return 'Waiting to send: per-minute limit reached.';
    case 'WAHA_DAILY_CAP':
      return 'Waiting to send: daily limit reached.';
    case 'WAHA_FIRST_CONTACT':
      return 'Waiting to send: spacing new customer conversations.';
    case 'WAHA_WAIT_CONNECTION':
      return 'Waiting to send: WhatsApp connection is unavailable.';
    case 'WAHA_OWNER_PAUSED':
    case 'OWNER_PAUSED':
      return 'The owner paused WhatsApp sending by setting the daily limit to zero.';
    case 'WAHA_RESTRICTED':
    case 'RESTRICTED':
      return 'WhatsApp has restricted the pharmacy number. Sending is paused. Tell the owner.';
    default:
      return null;
  }
}
