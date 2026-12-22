import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const globals = readFileSync(join(__dirname, 'globals.css'), 'utf8');

describe('global keyboard focus indicator', () => {
  const rule = globals.match(
    /(?:^|\n):focus-visible\s*\{\s*outline:\s*(\d+)px solid var\(--ring\);\s*outline-offset:\s*(\d+)px;\s*\}/
  );

  it('provides an unscoped focus-visible outline after layered component styles', () => {
    expect(rule, 'a global :focus-visible rule must cover bespoke controls').not.toBeNull();
    expect(Number(rule?.[1])).toBeGreaterThanOrEqual(2);
    expect(Number(rule?.[2])).toBeGreaterThanOrEqual(2);
    expect(globals.indexOf(rule?.[0] ?? '')).toBeGreaterThan(globals.lastIndexOf('@layer'));
  });

  it('keeps the full keyboard outline inside select items at the popup edges', () => {
    const itemRule = globals.match(
      /(?:^|\n)\[data-slot=['"]select-item['"]\]:focus-visible\s*\{\s*outline-offset:\s*(-?\d+)px;\s*\}/
    );

    expect(itemRule, 'select items need an inset focus outline').not.toBeNull();
    expect(itemRule?.index).toBeGreaterThan(globals.lastIndexOf('@layer'));
    // The 20px popup corners need 2px of clearance beyond the 16px item curve.
    const outlineWidth = Number(rule?.[1]);
    expect(Number(itemRule?.[1])).toBeLessThanOrEqual(-(outlineWidth + 2));
  });

  it('retains a system focus color in Windows forced-colors mode', () => {
    expect(globals).toMatch(
      /@media \(forced-colors: active\)\s*\{\s*:focus-visible\s*\{\s*outline-color:\s*Highlight;/
    );
  });
});
