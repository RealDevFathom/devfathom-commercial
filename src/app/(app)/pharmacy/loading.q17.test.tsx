import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';

import Loading from './loading';

it('does not suggest that the pharmacy route is onboarding', () => {
  render(<Loading />);

  expect(screen.queryByText(/onboarding/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/setup steps/i)).not.toBeInTheDocument();
});

it('announces the neutral loading message', () => {
  render(<Loading />);

  expect(within(screen.getByRole('status')).getByText('Loading...')).toBeVisible();
});
