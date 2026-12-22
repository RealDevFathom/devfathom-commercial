import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import { PURCHASING_TABS } from '../_lib/console';
import { AccessState, PurchasingTabs } from './console-chrome';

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
    PURCHASING_TABS.filter((tab) => tab.onlyWith !== 'brandMix').length
  );
  expect(screen.getByRole('link', { name: 'Price lists' })).toBeTruthy();
});

it('marks Brand mix as the current page when it is open', () => {
  render(<PurchasingTabs active={BRAND_MIX} brandMix />);
  expect(screen.getByRole('link', { name: 'Brand mix' }).getAttribute('aria-current')).toBe('page');
});

it('carries the active branch on every tab link', () => {
  render(<PurchasingTabs active="/pharmacy/purchasing" branchId="branch-1" brandMix />);
  for (const link of screen.getAllByRole('link')) {
    expect(link.getAttribute('href')).toMatch(/\?branch=branch-1$/);
  }
});

it('hides Returns & claims from someone the page would refuse', () => {
  const { unmount } = render(<PurchasingTabs active="/pharmacy/purchasing" returns={false} />);
  expect(screen.queryByRole('link', { name: 'Returns & claims' })).toBeNull();
  unmount();
  render(<PurchasingTabs active="/pharmacy/purchasing" />);
  expect(screen.getByRole('link', { name: 'Returns & claims' })).toBeTruthy();
});

it('says what to do when the surface is closed, with a way back to the Counter', () => {
  render(<AccessState moduleEnabled heading="Purchasing" description="Orders" />);
  expect(screen.getByText('You cannot open Purchasing. Ask the owner.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Back to the Counter' }).getAttribute('href')).toBe(
    '/pharmacy/counter'
  );
  expect(document.body.textContent).not.toMatch(/procurement capability|surface itself/);
});

it('gives a financial-access refusal its own title', () => {
  render(
    <AccessState
      moduleEnabled
      heading="Returns & claims"
      description="Returns"
      title="You cannot open Returns & claims"
      requirement="Ask the owner for financial report access."
    />
  );
  expect(screen.getByRole('heading', { name: 'You cannot open Returns & claims' })).toBeTruthy();
});
