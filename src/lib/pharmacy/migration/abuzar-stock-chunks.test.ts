import { expect, it } from 'vitest';
import { stockChunks } from './abuzar-stock-chunks';
it('bounds each commit and preserves all source row identities', () => {
  const ids = Array.from({ length: 26054 }, (_, i) => String(i));
  const chunks = stockChunks(ids);
  expect(chunks).toHaveLength(53);
  expect(Math.max(...chunks.map((c) => c.length))).toBe(500);
  expect(chunks.flat()).toEqual(ids);
});
