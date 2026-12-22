import { z } from 'zod';
import { ownerUploadInput } from './owner-import-input';
import { STAGING_MAX_UPLOAD_BYTES } from './staging-fields';

export {
  STAGING_FIELDS,
  STAGING_MAX_FILE_BYTES,
  STAGING_MAX_ROWS,
  STAGING_MAX_UPLOAD_BYTES,
  STAGING_MAX_XLSX_EXPANDED_BYTES,
} from './staging-fields';

const column = z.number().int().min(0).max(39);
export const stagingUploadInput = z
  .object({
    fileName: ownerUploadInput.shape.fileName,
    content: z
      .string()
      .min(4)
      .max(Math.ceil(STAGING_MAX_UPLOAD_BYTES / 3) * 4)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/)
      .refine((value) => value.length % 4 === 0, 'Upload a complete base64 file.'),
    /** `gzip` when the browser compressed the file before sending it. */
    encoding: z.enum(['identity', 'gzip']).default('identity'),
    branchId: z.string().min(1).max(128),
  })
  .strict();
/**
 * DEV-912: a products-only file (a catalogue with no stock) maps no quantity column and makes no
 * packs-or-units choice. When a quantity column is mapped, the choice is still required.
 */
export const stagingInput = stagingUploadInput
  .extend({
    quantityUnit: z.enum(['PACKS', 'UNITS']).optional(),
    mapping: z
      .object({
        product: column,
        quantity: column.optional(),
        pack: column.optional(),
        batch: column.optional(),
        expiry: column.optional(),
        mrp: column.optional(),
        cost: column.optional(),
        barcode: column.optional(),
      })
      .strict(),
  })
  .strict()
  .refine((input) => input.mapping.quantity === undefined || input.quantityUnit !== undefined, {
    message: 'Choose whether the quantity column counts packs or units.',
    path: ['quantityUnit'],
  });
export type StagingInput = z.input<typeof stagingInput>;
export type StagingUploadInput = z.input<typeof stagingUploadInput>;
