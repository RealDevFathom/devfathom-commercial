import { Prisma } from '@/generated/prisma/client';

// All report details use the customer-facing number of the scoped sale (alias s).
export const receiptLabel = Prisma.sql`COALESCE('Receipt ' || s."receiptNumber"::text, 'Receipt number unavailable')`;
