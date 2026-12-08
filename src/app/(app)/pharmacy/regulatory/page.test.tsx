import { render, screen } from '@testing-library/react';
import { TRPCError } from '@trpc/server';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ regulatory: vi.fn(), fbrTier1Status: vi.fn() }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: async () => ({}) }));
vi.mock('@/server/routers/pharmacy-onboarding', () => ({
  pharmacyOnboardingRouter: { createCaller: () => mocks },
}));
vi.mock('@/components/pharmacy/regulatory-profile-form', () => ({
  PharmacyRegulatoryProfileForm: () => <div>profile form</div>,
}));
vi.mock('@/components/pharmacy/fbr-tier1-summary', () => ({ FbrTier1Summary: () => null }));

import Page from './page';

beforeEach(() => vi.resetAllMocks());

it('tells a person who is refused to ask the owner, with no retry link', async () => {
  mocks.regulatory.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  render(await Page({ searchParams: Promise.resolve({}) }));
  expect(screen.getByText('This page is not available to you')).toBeInTheDocument();
  expect(screen.getByText(/Ask the owner/)).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Try again' })).not.toBeInTheDocument();
});

it('says the page could not be loaded, with a retry link, for any other failure', async () => {
  mocks.regulatory.mockRejectedValue(new Error('database down'));
  render(await Page({ searchParams: Promise.resolve({ branch: 'branch-1' }) }));
  expect(screen.getByText('The regulatory profile could not be loaded')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Try again' })).toHaveAttribute(
    'href',
    '/pharmacy/regulatory?branch=branch-1'
  );
  expect(screen.queryByText('This page is not available to you')).not.toBeInTheDocument();
});
