import 'server-only';
import { getUpload } from '@/lib/storage';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
export async function walletLogo(
  db: ScopedDb,
  organizationId: string,
  design: { logoFileId?: string | null; logoPng: Uint8Array | null }
) {
  if (!design.logoFileId) return design.logoPng;
  const row = await db.uploadedFile.findFirst({
    where: {
      organizationId,
      name: design.logoFileId,
      ownerType: 'WALLET_LOGO',
      ownerId: organizationId,
    },
    select: { name: true },
  });
  if (!row) return design.logoPng;
  try {
    return await getUpload(organizationId, row.name);
  } catch {
    console.warn('Wallet logo unavailable.');
    return null;
  }
}
