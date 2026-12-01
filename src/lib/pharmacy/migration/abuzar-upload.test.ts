// @vitest-environment node
import { expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import { readExportFile } from './abuzar-upload';
it('counts expanded bytes while reading a compressed prepared file', async () => {
  const file = new Blob([new Uint8Array(gzipSync('synthetic record'))]);
  await expect(readExportFile(file, true, 16)).resolves.toEqual(Buffer.from('synthetic record'));
  await expect(readExportFile(file, true, 8)).rejects.toThrow(/limit/);
});
