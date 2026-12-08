import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { COUNTER_SHEET_BACKDROP } from './counter-sheet';

test('renders the counter backdrop with a theme-independent dim and no blur', () => {
  const markup = renderToStaticMarkup(<div className={COUNTER_SHEET_BACKDROP} />);
  const classes = markup.match(/class="([^"]*)"/)?.[1].split(' ');

  expect(classes).toContain('bg-(--overlay-backdrop)');
  const css = readFileSync(resolve(__dirname, '../../../app/globals.css'), 'utf8');
  for (const selector of [':root', "[data-theme='dark']"]) {
    const surfaceTokens = css.split(`\n${selector} {\n`)[1]?.split('\n}')[0];
    expect(surfaceTokens, selector).toContain('--overlay-backdrop: rgb(0 0 0 / 45%);');
  }
  expect(classes).not.toContain('bg-foreground/45');
  expect(classes).toContain('backdrop-blur-none');
  expect(classes).toContain('supports-backdrop-filter:backdrop-blur-none');
});
