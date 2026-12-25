import { describe, expect, it } from 'vitest';
import { loginVertical } from '@/app/login/vertical';
import { ALL_VERTICALS } from '@/lib/vertical-catalog';
import { demos, demoVerticalForPath } from './public-demos';

describe('public product demos', () => {
  it('offers all five public demos, including the University preview', () => {
    const expected = ['agency', 'restaurant', 'pharmacy', 'hotel', 'university'];
    expect(Object.keys(demos).sort()).toEqual(expected.sort());
    for (const slug of expected) {
      expect(demoVerticalForPath(`/demo/${slug}`)).toBe(slug);
    }
  });

  it.each(ALL_VERTICALS)('includes the %s workspace in the directory', (vertical: string) => {
    const slug = vertical === 'UNIVERSITY' ? 'university' : loginVertical(vertical);
    expect(Object.hasOwn(demos, slug)).toBe(true);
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
