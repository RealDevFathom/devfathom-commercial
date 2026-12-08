import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import { PURCHASING_TABS } from '../_lib/console';
import { PurchasingTabs } from './console-chrome';

afterEach(cleanup);

const BRAND_MIX = '/pharmacy/purchasing/brand-mix';

it('offers Brand mix after Price lists to someone who may open it', () => {
  render(<PurchasingTabs active="/pharmacy/purchasing" brandMix />);
  const links = screen.getAllByRole('link').map((link) => link.textContent);
  expect(links.at(-1)).toBe('Brand mix');
  expect(links.at(-2)).toBe('Price lists');
  expect(screen.getByRole('link', { name: 'Brand mix' }).getAttribute('href')).toBe(BRAND_MIX);
});

it('does not offer Brand mix to anyone else, and keeps every other tab', () => {
  render(<PurchasingTabs active="/pharmacy/purchasing" />);
  expect(screen.queryByRole('link', { name: 'Brand mix' })).toBeNull();
  expect(screen.getAllByRole('link')).toHaveLength(
    PURCHASING_TABS.filter((tab) => !tab.onlyWith).length
  );
  expect(screen.getByRole('link', { name: 'Price lists' })).toBeTruthy();
});

it('marks Brand mix as the current page when it is open', () => {
  render(<PurchasingTabs active={BRAND_MIX} brandMix />);
  expect(screen.getByRole('link', { name: 'Brand mix' }).getAttribute('aria-current')).toBe('page');
});
