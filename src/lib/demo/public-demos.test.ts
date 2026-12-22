import { describe, expect, it } from 'vitest';
import { loginVertical } from '@/app/login/vertical';
import { ALL_VERTICALS } from '@/lib/vertical-catalog';
import { demos, demoVerticalForPath } from './public-demos';

describe('public product demos', () => {
  it('covers every catalog vertical at its sign-in slug', () => {
    const expected = ALL_VERTICALS.map((vertical) => loginVertical(vertical));
    expect(Object.keys(demos).sort()).toEqual(expected.sort());
    for (const slug of expected) {
      expect(demoVerticalForPath(`/demo/${slug}`)).toBe(slug);
    }
  });

  it.each([
    '/demo/restaurants',
    '/demo/restaurants/access',
    '/demo/agency/tasks',
    '/demo/constructor',
    '/login/agency',
  ])('leaves other routes on their own providers, including %s', (path) =>
    expect(demoVerticalForPath(path)).toBeNull()
  );
});
