import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('links expiry advice and the daily work pack to their operational report sections', () => {
  const misplaced: string[] = [];
  function inspect(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'generated') inspect(path);
      } else if (/\.tsx?$/.test(entry.name) && !entry.name.includes('.test.')) {
        const text = readFileSync(path, 'utf8');
        if (/\/pharmacy\/reports(?:\?[^"'`\n]*)?#(?:expiry-advisor|daily-work-pack)\b/.test(text))
          misplaced.push(path);
      }
    }
  }
  inspect('src');
  expect(misplaced).toEqual([]);
});
