import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// Source-scan contract: a table that scrolls sideways must be a named region
// the keyboard can focus, otherwise a keyboard user cannot reach hidden columns.

const repoRoot = join(__dirname, '../../../..');
const roots = [join(repoRoot, 'src/app/(app)/pharmacy'), join(repoRoot, 'src/components/pharmacy')];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.tsx') && !/\.(test|spec)\.tsx$/.test(path) ? [path] : [];
  });
}

const files = roots.flatMap(sourceFiles);
const FOCUS_RING = /focus-visible:(outline|ring)-ring/;

// Left on purpose: the cart's wrapper holds quantity and price inputs, so the
// keyboard already reaches every column by tabbing, and a separate tab stop would
// slow the till. This is the only exception. Other wrappers that hold inputs or
// buttons (stock count sheet, unrecorded-expiry rows, shelf-label approve/reject)
// stay focusable on purpose: their controls do not guarantee that every column of
// a sideways-scrolling table can be reached, so the region itself must be a tab stop.
const LEFT_ALONE = new Set(['src/components/pharmacy/counter/counter-cart.tsx']);

type Wrapper = { where: string; tag: string };

/** `<div ... overflow-(x-)auto ...>` directly followed by a table. */
function divWrappers(): Wrapper[] {
  const found: Wrapper[] = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/<div\b[^>]*>/g)) {
      const tag = match[0];
      if (!/overflow-(x-)?auto/.test(tag)) continue;
      // The table may sit further down than the first few characters, but it
      // must be inside this wrapper: stop at the first closing div.
      const rest = source.slice(match.index! + tag.length);
      const closing = rest.search(/<\/div>/);
      const inside = closing === -1 ? rest : rest.slice(0, closing);
      if (!/<table\b/i.test(inside)) continue;
      if (!LEFT_ALONE.has(relative(repoRoot, file)))
        found.push({ where: relative(repoRoot, file), tag });
    }
  }
  return found;
}

/** Every shared `<Table ...>` opening tag; it scrolls inside its own container. */
function tableComponents(): Wrapper[] {
  const found: Wrapper[] = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/<Table(?=[\s>])[\s\S]*?\n?\s*>(?=\s*\n)/g)) {
      found.push({ where: relative(repoRoot, file), tag: match[0] });
    }
  }
  return found;
}

/** A scrolling `<pre>` is not a table but hides text the same way. */
function scrollingPres(): Wrapper[] {
  const found: Wrapper[] = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/<pre\b[^>]*>/g)) {
      if (/overflow-(x-|y-)?(auto|scroll)/.test(match[0]))
        found.push({ where: relative(repoRoot, file), tag: match[0] });
    }
  }
  return found;
}

describe('pharmacy scrolling tables are keyboard reachable', () => {
  const divs = divWrappers();
  const components = tableComponents();

  it('finds the wrappers it is meant to check', () => {
    expect(divs.length).toBe(51);
    expect(components.length).toBe(23);
  });

  it.each(divs.map((w) => [w.where, w.tag] as const))(
    '%s: a sideways-scrolling table wrapper has a region role, a label and a tab stop',
    (_where, tag) => {
      expect(tag).toContain('role="region"');
      expect(tag).toMatch(/aria-label=(\{[^}]+\}|"[^"]+")/);
      expect(tag).toContain('tabIndex={0}');
      expect(tag).toMatch(FOCUS_RING);
    }
  );

  it.each(components.map((w) => [w.where, w.tag] as const))(
    '%s: a shared Table sets region, label and tab stop on its container',
    (_where, tag) => {
      expect(tag).toContain('containerProps');
      expect(tag).toContain("role: 'region'");
      expect(tag).toMatch(/'aria-label': ('[^']+'|`[^`]+`|[a-zA-Z.]+)/);
      expect(tag).toContain('tabIndex: 0');
      expect(tag).toMatch(FOCUS_RING);
    }
  );
});

describe('pharmacy scrolling text blocks are keyboard reachable', () => {
  const pres = scrollingPres();

  it('finds the blocks it is meant to check', () => {
    expect(pres.length).toBe(2);
  });

  it.each(pres.map((w) => [w.where, w.tag] as const))(
    '%s: a scrolling <pre> has a region role, a label and a tab stop',
    (_where, tag) => {
      expect(tag).toContain('role="region"');
      expect(tag).toMatch(/aria-label=(\{[^}]+\}|"[^"]+")/);
      expect(tag).toContain('tabIndex={0}');
      expect(tag).toMatch(FOCUS_RING);
    }
  );
});
