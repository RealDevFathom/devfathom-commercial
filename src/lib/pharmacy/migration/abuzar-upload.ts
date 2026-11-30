import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
export async function readExportFile(file: Blob, compressed: boolean, limit: number) {
  const input = Readable.fromWeb(file.stream() as ReadableStream<Uint8Array>);
  const output = compressed ? input.pipe(createGunzip()) : input;
  let size = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of output) {
      size += chunk.length;
      if (size > limit) throw new Error('Prepared file exceeds the expanded size limit.');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } finally {
    output.destroy();
    input.destroy();
  }
}
