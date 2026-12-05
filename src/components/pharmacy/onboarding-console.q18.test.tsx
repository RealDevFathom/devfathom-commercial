import { render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { expect, it, vi } from 'vitest';

import { PharmacyOnboardingConsole } from './onboarding-console';

vi.mock('@/lib/trpc', () => ({
  trpc: { pharmacyOnboarding: { recordGate: { useMutation: () => ({}) } } },
}));

type Overview = ComponentProps<typeof PharmacyOnboardingConsole>['initial'];

const refusal = 'Activation is refused until this step is done: Organization type.';
const checklistReady = 'Every readiness step is done. This pharmacy can be activated.';
const outstanding: Overview['items'][number] = {
  key: 'organization_type',
  step: 1,
  label: 'Organization type',
  state: 'NEEDS_YOU',
  why: 'Record the organization type.',
  href: null,
  linkLabel: null,
  blocksActivation: true,
  attestable: true,
};
const overview: Overview = {
  organization: { displayName: 'Example Pharmacy', status: 'ONBOARDING', vertical: 'PHARMACY' },
  items: [outstanding],
  blocking: [outstanding],
  doneCount: 0,
  totalCount: 12,
  ready: false,
  activationSummary: refusal,
};

it('shows ready to sell for an approved pharmacy even with outstanding setup steps', () => {
  render(
    <PharmacyOnboardingConsole
      initial={{ ...overview, organization: { ...overview.organization, status: 'ACTIVE' } }}
    />
  );
  expect(screen.getByText('Ready to sell')).toBeVisible();
  expect(screen.queryByText('Blocked')).not.toBeInTheDocument();
  expect(screen.queryByText(refusal)).not.toBeInTheDocument();
  expect(screen.queryByText(/It can sell now/)).not.toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Your setup steps' })).toBeVisible();
  expect(screen.getByText(outstanding.label)).toBeVisible();
});

it('shows the refusal reason without a second approval message', () => {
  render(<PharmacyOnboardingConsole initial={overview} />);
  expect(screen.getByText('Blocked')).toBeVisible();
  expect(screen.getByText(refusal)).toBeVisible();
  expect(screen.queryByText(/not approved yet/)).not.toBeInTheDocument();
  expect(screen.queryByText('Ready to sell')).not.toBeInTheDocument();
});

it('shows pending approval when the checklist is complete but the pharmacy is not approved', () => {
  render(
    <PharmacyOnboardingConsole
      initial={{ ...overview, blocking: [], ready: true, activationSummary: checklistReady }}
    />
  );
  expect(screen.getByText('Pending approval')).toBeVisible();
  expect(screen.getByText(/waiting for DevFathom approval before it can sell/)).toBeVisible();
  expect(screen.queryByText(checklistReady)).not.toBeInTheDocument();
  expect(screen.queryByText('Ready to sell')).not.toBeInTheDocument();
});

it('does not imply approval for a suspended pharmacy with a complete checklist', () => {
  render(
    <PharmacyOnboardingConsole
      initial={{
        ...overview,
        organization: { ...overview.organization, status: 'SUSPENDED' },
        blocking: [],
        ready: true,
        activationSummary: checklistReady,
      }}
    />
  );
  expect(screen.getByText('Not active')).toBeVisible();
  expect(
    screen.getByText('This pharmacy cannot sell because its status is suspended.')
  ).toBeVisible();
  expect(screen.queryByText(checklistReady)).not.toBeInTheDocument();
  expect(screen.queryByText('Ready to sell')).not.toBeInTheDocument();
});
