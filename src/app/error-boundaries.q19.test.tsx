import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import AppError from './(app)/error';
import RootError from './error';

describe.each([
  ['app', AppError],
  ['root', RootError],
] as const)('%s error boundary', (_name, ErrorBoundary) => {
  it('shows fixed guidance without rendering the technical error message', () => {
    const error = new Error('Synthetic rendering failure details');

    render(<ErrorBoundary error={error} reset={vi.fn()} />);

    expect(screen.queryByText(error.message, { exact: false })).not.toBeInTheDocument();
    expect(
      screen.getByText(
        'This screen could not be opened. Your work so far is safe. Try again, or tell the owner if it keeps happening.'
      )
    ).toBeVisible();
    expect(screen.queryByText(/^Reference:/)).not.toBeInTheDocument();
  });

  it('shows the support reference and lets staff retry', () => {
    const error = Object.assign(new Error('Synthetic rendering failure details'), {
      digest: '1234567890',
    });
    const reset = vi.fn();

    render(<ErrorBoundary error={error} reset={reset} />);

    expect(screen.queryByText(error.message, { exact: false })).not.toBeInTheDocument();
    expect(screen.getByText('Reference: 1234567890')).toBeVisible();
    expect(reset).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(reset).toHaveBeenCalledTimes(1);
  });
});
