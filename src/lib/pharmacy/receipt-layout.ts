import { z } from 'zod';
import {
  DEFAULT_RECEIPT_LAYOUT,
  ReceiptLayoutSchema,
  receiptTextSchema,
  SaveReceiptLayoutSchema,
} from '@/lib/receipts/configuration';

export const textBlocks = ['businessText', 'headerText', 'footerText'] as const;
export const optionalSections = ['logo', ...textBlocks, 'brandingQr'] as const;
const alignment = z.enum(['start', 'center', 'end']);
const emphasis = z.enum(['normal', 'bold', 'large']);
export const brandingCaption = 'Scan for our website - not a tax invoice';
const website = receiptTextSchema(213)
  .url()
  .regex(/^https:\/\/[^\s<>"\\]+$/i)
  .refine((value) => new TextEncoder().encode(value).length <= 213, 'Website address is too long.');

export const ReceiptDesignSchema = ReceiptLayoutSchema.extend({
  version: z.literal(2),
  alignment: z.record(z.enum(textBlocks), alignment),
  emphasis: z.record(z.enum(textBlocks), emphasis),
  sections: z
    .array(z.enum(optionalSections))
    .max(optionalSections.length)
    .refine((ids) => new Set(ids).size === ids.length, 'Choose each section once.'),
  logo: z
    .object({ assetId: z.uuid(), maxWidthMm: z.number().int().min(8).max(48) })
    .strict()
    .optional(),
  brandingQr: z.object({ url: website }).strict().optional(),
  locale: z.enum(['en', 'ur', 'both']),
}).strict();
const prohibitedClaims = [
  'approved by government',
  'tax invoice',
  'FBR',
  'verified',
  'certified',
  'approved by',
  'licensed by',
  'DRAP approved',
  'government approved',
  'govt approved', // Also matches “govt. approved” and other punctuation variants.
] as const;

function compileClaimPattern(phrase: (typeof prohibitedClaims)[number]) {
  const letters = phrase.toLowerCase().replaceAll(' ', '');
  const pattern = [...letters].join(String.raw`[\s\p{P}\p{S}\p{Cf}]*`);
  return {
    phrase,
    pattern: new RegExp(String.raw`(?<![\p{L}\p{N}])${pattern}(?![\p{L}\p{N}])`, 'u'),
  };
}

let claimPatterns: ReturnType<typeof compileClaimPattern>[] | undefined;

export function receiptClaimIssues(layout: Pick<ReceiptDesign, (typeof textBlocks)[number]>) {
  const patterns = (claimPatterns ??= prohibitedClaims.map(compileClaimPattern));
  return textBlocks.flatMap((field) => {
    const text = layout[field].normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
    const claim = patterns.find(({ pattern }) => pattern.test(text));
    if (claim)
      return [{ field, message: `Remove “${claim.phrase}” from the receipt text before saving.` }];

    const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
    const mixesAlphabets = words.some(
      (word) =>
        /(?=\p{L})\p{Script=Latin}/u.test(word) &&
        /(?=\p{L})[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(word)
    );
    return mixesAlphabets
      ? [{ field, message: 'Use one alphabet per word in the receipt text before saving.' }]
      : [];
  });
}

export const ReceiptDesignForSaveSchema = ReceiptDesignSchema.superRefine((layout, ctx) => {
  for (const { field, message } of receiptClaimIssues(layout))
    ctx.addIssue({ code: 'custom', path: [field], message });
});

export const PharmacyReceiptLayoutSchema = z.discriminatedUnion('version', [
  ReceiptLayoutSchema,
  ReceiptDesignSchema,
]);
export const SavePharmacyReceiptLayoutSchema = SaveReceiptLayoutSchema.extend({
  layout: PharmacyReceiptLayoutSchema,
}).strict();
export type ReceiptDesign = z.infer<typeof ReceiptDesignSchema>;
export type PharmacyReceiptLayout = z.infer<typeof PharmacyReceiptLayoutSchema>;
export function safePharmacyLayout(value: unknown): PharmacyReceiptLayout {
  const parsed = PharmacyReceiptLayoutSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_RECEIPT_LAYOUT;
}
export function receiptDesign(value: unknown): ReceiptDesign {
  const layout = safePharmacyLayout(value);
  if (layout.version === 2) return layout;
  return {
    ...layout,
    version: 2,
    alignment: { businessText: 'start', headerText: 'start', footerText: 'start' },
    emphasis: { businessText: 'normal', headerText: 'normal', footerText: 'normal' },
    sections: [...optionalSections],
    locale: 'en',
  };
}

/** The saved layout with only the paper fields replaced; every other field is preserved. */
export function layoutWithPaper<T extends PharmacyReceiptLayout>(
  layout: T,
  paper: 'THERMAL' | 'THERMAL_58' | 'A4'
): T {
  if (paper === 'A4') return { ...layout, browserPaper: 'A4' };
  const thermal: T = { ...layout, paperWidth: paper === 'THERMAL_58' ? 58 : 80 };
  delete thermal.browserPaper;
  return thermal;
}
