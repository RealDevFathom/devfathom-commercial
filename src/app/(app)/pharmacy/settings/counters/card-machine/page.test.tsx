import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import CardMachinePage from './page';

const context = vi.hoisted(() => vi.fn());
vi.mock('@/server/trpc', () => ({ createTRPCContext: context }));

afterEach(cleanup);

function setup(
  role = 'ADMIN',
  isSupportSession = false,
  organizationId = 'synthetic',
  enabledModules = ['pharmacy-counter']
) {
  context.mockResolvedValue({
    organization: { id: 'synthetic' },
    session: { user: { role, isSupportSession, organizationId } },
    entitlements: { enabledModules },
  });
}

it('offers the fake-machine diagnostic to the pharmacy counter administrator', async () => {
  setup();
  render(await CardMachinePage());
  expect(screen.getByRole('button', { name: 'Use built-in fake machine' })).toBeEnabled();
});

it.each([
  ['CASHIER', false, 'synthetic', ['pharmacy-counter']],
  ['ADMIN', true, 'synthetic', ['pharmacy-counter']],
  ['ADMIN', false, 'another-synthetic-org', ['pharmacy-counter']],
  ['ADMIN', false, 'synthetic', []],
] as const)(
  'guards direct access for role %s, support %s, organization %s, modules %j',
  async (role, support, org, modules) => {
    setup(role, support, org, [...modules]);
    render(await CardMachinePage());
    expect(
      screen.getByRole('heading', { name: 'Pharmacy administrator access required' })
    ).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  }
);
