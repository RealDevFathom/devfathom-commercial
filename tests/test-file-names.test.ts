// @vitest-environment node
import { existsSync, globSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps TSX tests visible to TypeScript when Vitest discovers both extensions', () => {
  // TypeScript's include patterns prefer a sibling .test.ts over .test.tsx.
  const tests = globSync(['src/**/*.test.tsx', 'tests/**/*.test.tsx']);
  const shadowed = tests.filter((file) => existsSync(file.replace(/\.tsx$/, '.ts')));

  expect(shadowed).toEqual([]);
});
