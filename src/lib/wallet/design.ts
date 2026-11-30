import 'server-only';
import { randomUUID } from 'node:crypto';
import { putUpload, deleteUpload } from '@/lib/storage';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { claimUploadReference, registerUpload } from '@/lib/uploads/registry';
import { uploadRateRefusal, UPLOAD_RATE_MESSAGE } from '@/lib/uploads/multipart-request';
import sharp from 'sharp';
import { z } from 'zod';

import { mintWalletAlias } from './alias';

const colour = z.string().regex(/^#[a-f0-9]{6}$/i);
export const cardDesignInput = z
  .object({
    programDisplayName: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[\p{L}\p{M}\p{N} &’'.,()\-]+$/u)
      .refine(
        (value) => !/(?:[\p{L}\p{N}-]+\.)+[a-z]{2,}\b/iu.test(value),
        'Enter a programme name without a link.'
      ),
    backgroundColor: colour,
    foregroundColor: colour,
    enabled: z.boolean(),
    // Omitted keeps the saved logo. Null removes it. Only a local image upload is accepted.
    logo: z.string().base64().max(350_000).nullable().optional(),
  })
  .strict();
export type CardDesignInput = z.infer<typeof cardDesignInput>;

export async function saveCardDesign(
  organizationId: string,
  userId: string,
  input: CardDesignInput
) {
  const { logo, ...design } = cardDesignInput.parse(input);
  let logoPng: Uint8Array<ArrayBuffer> | null | undefined;
  if (logo === null) logoPng = null;
  else if (logo) {
    if (await uploadRateRefusal(userId, organizationId)) throw new Error(UPLOAD_RATE_MESSAGE);
    const bytes = Buffer.from(logo, 'base64');
    if (bytes.length > 256 * 1024) throw new Error('Choose a PNG no larger than 256 KB.');
    if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
      throw new Error('Choose a PNG image.');
    logoPng = Uint8Array.from(
      await sharp(bytes, { limitInputPixels: 4_000_000 })
        .resize(240, 240, { fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer()
    );
  }
  const name = logoPng ? randomUUID() + '-wallet.png' : null;
  if (name && logoPng) await putUpload(organizationId, name, Buffer.from(logoPng), 'image/png');
  try {
    return await withTenantDb(organizationId, async (db) => {
      if (name) {
        await registerUpload(db, { name, uploadedById: userId });
        await claimUploadReference(db, {
          ref: '/api/files/' + name,
          userId,
          owner: { type: 'WALLET_LOGO', id: organizationId },
        });
      }
      const data = {
        ...design,
        ...(logoPng !== undefined ? { logoPng: null, logoFileId: name } : {}),
      };
      return db.walletTenantConfig.upsert({
        where: { organizationId },
        create: {
          organizationId,
          ...data,
          googleClassSuffix: mintWalletAlias().replace('wla_', 'wgc_'),
        },
        update: data,
        select: { id: true },
      });
    });
  } catch (error) {
    if (name) await deleteUpload(organizationId, name).catch(() => undefined);
    throw error;
  }
}
