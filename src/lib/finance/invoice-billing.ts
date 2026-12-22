import { z } from 'zod';

export const invoiceBillingFields = z.object({
  clientId: z.string().trim().min(1).optional(),
  billingName: z.string().trim().min(1).max(200).optional(),
  billingEmail: z.string().trim().email().max(254).optional(),
});

// A saved client and a manually entered billing recipient are mutually
// exclusive. In particular, a caller cannot override a CRM contact's email.
export function validInvoiceBilling(input: z.infer<typeof invoiceBillingFields>) {
  return input.clientId
    ? input.billingName === undefined && input.billingEmail === undefined
    : Boolean(input.billingName);
}

export const invoiceBillingError = 'Choose a client or enter a separate billing name.';
