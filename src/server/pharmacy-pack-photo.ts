import 'server-only';
import { TRPCError } from '@trpc/server';
import sharp from 'sharp';
import { z } from 'zod';
import { rateLimit } from '@/lib/rate-limit';
import {
  assertSingleFrameImage,
  decodeBoundedImageBase64,
  MAX_PRESCRIPTION_FILE_BYTES,
} from '@/lib/pharmacy/prescription-files';
const MAX_PHOTO_BASE64 = 4 * Math.ceil(MAX_PRESCRIPTION_FILE_BYTES / 3);
/** Longest edge sent to the reader. Enough for a batch print; bounds provider cost. */
const READER_MAX_EDGE = 2000;
/** Per-user reads per minute. A bench photographs packs one at a time. */
export const PACK_LABEL_READS_PER_MINUTE = 20;
/** Tenant-wide ceiling, so many receivers cannot multiply provider spend. */
export const PACK_LABEL_TENANT_READS_PER_MINUTE = 60;

export const NOT_READ = 'The pack photo could not be read. Enter the batch and expiry by hand.';

export const packPhotoInput = z
  .object({
    contentType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    dataBase64: z.string().min(1).max(MAX_PHOTO_BASE64),
  })
  .strict();

// The same bench cannot double its photo quota by switching between Stock and Goods in.
export async function preparePackPhoto(
  { organizationId, actorId }: { organizationId: string; actorId: string },
  photo: z.infer<typeof packPhotoInput>
) {
  const limited = await rateLimit(
    `pharmacy-pack-label:${organizationId}:${actorId}`,
    PACK_LABEL_READS_PER_MINUTE,
    60_000
  );
  const tenantLimited = limited.ok
    ? await rateLimit(
        `pharmacy-pack-label:org:${organizationId}`,
        PACK_LABEL_TENANT_READS_PER_MINUTE,
        60_000
      )
    : limited;
  if (!tenantLimited.ok) {
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many pack photos in a minute. Wait a moment, or enter the values by hand.',
    });
  }

  const bytes = decodeBoundedImageBase64(photo.dataBase64);
  await assertSingleFrameImage(bytes, photo.contentType);
  return { bytes, content: await readerImage(bytes) };
}

/** Re-encode: drops EXIF/GPS and any trailing payload, bounds the pixels sent out. */
async function readerImage(bytes: Buffer): Promise<Buffer> {
  try {
    return await sharp(bytes, { limitInputPixels: 25_000_000, failOn: 'warning' })
      .rotate()
      // JPEG has no alpha: a transparent label would otherwise turn black.
      .flatten({ background: '#ffffff' })
      .resize({
        width: READER_MAX_EDGE,
        height: READER_MAX_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 85 })
      .toBuffer();
  } catch {
    throw new TRPCError({ code: 'BAD_REQUEST', message: NOT_READ });
  }
}
