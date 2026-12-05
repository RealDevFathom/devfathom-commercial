import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { COUNTER_SHEET_BACKDROP } from './counter-sheet';

test('renders the counter backdrop with a theme-independent dim and no blur', () => {
  const markup = renderToStaticMarkup(<div className={COUNTER_SHEET_BACKDROP} />);
  const classes = markup.match(/class="([^"]*)"/)?.[1].split(' ');

  expect(classes).toContain('bg-black/45');
  expect(classes).not.toContain('bg-foreground/45');
  expect(classes).toContain('backdrop-blur-none');
  expect(classes).toContain('supports-backdrop-filter:backdrop-blur-none');
});
