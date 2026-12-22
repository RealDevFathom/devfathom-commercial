import { z } from 'zod';

export const HOTEL_TAX_PROVINCES = [
  'PUNJAB',
  'SINDH',
  'KP',
  'BALOCHISTAN',
  'ICT',
  'GB',
  'AJK',
] as const;

export const minorAmountSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const optionalReferenceSchema = z.string().trim().min(1).nullable().optional();

/**
 * Configuration projection, not a second profile/version model. `productClass`
 * and `priceMode` follow the platform's product-class tax rules. Publication,
 * effective-date resolution and tenant/branch authorization stay with callers.
 * H-D05: missing/null configuration is allowed in drafts, never inferred from province.
 */
export const hotelTaxProfileSchema = z.object({
  productClass: z.literal('HOTEL'),
  province: z.enum(HOTEL_TAX_PROVINCES).nullable().optional(),
  eventServicesTaxBps: z.number().int().min(0).max(10_000).nullable().optional(),
  roomServicesTaxBps: z.number().int().min(0).max(10_000).nullable().optional(),
  priceMode: z.enum(['EXCLUSIVE', 'INCLUSIVE']).nullable().optional(),
  // Each amount is an explicitly configured, additional levy for this room-night.
  // No inferred per-bed count, percentage, compounding or levy exemption policy.
  levies: z
    .array(z.object({ code: z.string().trim().min(1).max(80), amountMinor: minorAmountSchema }))
    .refine((levies) => new Set(levies.map((levy) => levy.code)).size === levies.length, {
      message: 'Levy codes must be unique',
    })
    .nullable()
    .optional(),
  ntn: optionalReferenceSchema,
  strn: optionalReferenceSchema,
  eInvoiceEnabled: z.boolean().nullable().default(false),
  integrationId: optionalReferenceSchema,
  submissionMode: z.enum(['SIMULATED', 'REAL']).nullable().default('SIMULATED'),
});

export type HotelTaxProfileInput = z.input<typeof hotelTaxProfileSchema>;

/** Validates configuration shape only; does not establish legal or go-live readiness. */
export function validateHotelTaxProfile(input: unknown) {
  return hotelTaxProfileSchema.parse(input);
}

// A saved profile must be usable for a quote. An explicit zero and an empty
// levy list are decisions, unlike the missing fields allowed in drafts.
export const publishedHotelTaxProfileSchema = hotelTaxProfileSchema.extend({
  province: hotelTaxProfileSchema.shape.province.unwrap().unwrap(),
  priceMode: hotelTaxProfileSchema.shape.priceMode.unwrap().unwrap(),
  roomServicesTaxBps: hotelTaxProfileSchema.shape.roomServicesTaxBps.unwrap().unwrap(),
  levies: hotelTaxProfileSchema.shape.levies
    .unwrap()
    .unwrap()
    .max(100)
    .refine(
      (items) => Number.isSafeInteger(items.reduce((total, levy) => total + levy.amountMinor, 0)),
      'The total levy is too large.'
    ),
});
