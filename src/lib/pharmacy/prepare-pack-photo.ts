/** Matches the server's bounded-image limit. */
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
/** Longest edge kept on the device before upload; plenty for a printed batch. */
const MAX_EDGE = 2000;
export const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
type PhotoType = (typeof PHOTO_TYPES)[number];

function isPhotoType(value: string): value is PhotoType {
  return (PHOTO_TYPES as readonly string[]).includes(value);
}

export function base64Of(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('The photo could not be read. Take it again.'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      if (comma < 0) reject(new Error('The photo could not be read. Take it again.'));
      else resolve(result.slice(comma + 1));
    };
    reader.readAsDataURL(blob);
  });
}

/**
 * Downscale and re-encode on the device: smaller uploads on a phone, and the
 * canvas drops EXIF (including location) before anything leaves the bench.
 * Fails closed when the browser cannot re-encode it, so the original file and
 * its metadata are never uploaded; manual entry stays available.
 */
export async function preparedPhoto(
  file: File
): Promise<{ contentType: PhotoType; dataBase64: string }> {
  if (!isPhotoType(file.type)) throw new Error('Use a JPEG, PNG or WebP photo.');
  if (file.size === 0) throw new Error('That photo is empty. Take it again.');
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no canvas');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.85)
    );
    if (!blob || blob.size === 0 || blob.size > MAX_PHOTO_BYTES) throw new Error('no blob');
    return { contentType: 'image/jpeg', dataBase64: await base64Of(blob) };
  } catch {
    throw new Error(
      'This photo could not be prepared on this device. Take it again, or enter the batch and expiry by hand.'
    );
  }
}
