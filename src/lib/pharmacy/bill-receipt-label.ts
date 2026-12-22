import { formatWorkspaceDateTime, pharmacyShopTimezone } from '@/lib/timezone';

/**
 * How a bill is named where a pharmacist picks it: its receipt number, or, while no receipt has
 * been issued, the time it was opened on the shop's wall clock (never a raw UTC timestamp).
 */
export function billReceiptLabel(
  sale: { receiptNumber: string | number | null; createdAt: Date },
  organizationTimezone: string | null | undefined
): string {
  return sale.receiptNumber === null
    ? `Receipt unissued · Opened ${formatWorkspaceDateTime(sale.createdAt, pharmacyShopTimezone(organizationTimezone))}`
    : `Receipt ${sale.receiptNumber}`;
}
