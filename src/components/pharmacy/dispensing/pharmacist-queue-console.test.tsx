import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const queue = vi.hoisted(() => ({ items: [] as unknown[] }));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ pharmacyDispensing: { reviewQueue: { invalidate: vi.fn() } } }),
    pharmacyDispensing: {
      reviewQueue: {
        useQuery: () => ({
          isLoading: false,
          error: null,
          data: { items: queue.items, currentUserId: 'user' },
        }),
      },
      decideReview: { useMutation: () => ({ mutateAsync: vi.fn() }) },
    },
  },
}));

import { PharmacistQueueConsole } from './pharmacist-queue-console';

afterEach(() => {
  cleanup();
  queue.items = [];
});

describe('pharmacist queue empty state', () => {
  it('describes the page in shop words', () => {
    render(<PharmacistQueueConsole />);
    expect(screen.getByText(/in the order they came in/)).toBeInTheDocument();
    expect(screen.queryByText(/triage/i)).toBeNull();
  });

  it('explains what appears in the queue and links to the Counter', () => {
    render(<PharmacistQueueConsole />);

    expect(screen.getByRole('heading', { name: 'Queue clear' })).toBeInTheDocument();
    expect(
      screen.getByText(/Review records link prescription lines to sale lines/)
    ).toHaveTextContent('Controlled sales recorded at the Counter create a review record here.');
    expect(screen.getByRole('link', { name: 'Go to Counter' })).toHaveAttribute(
      'href',
      '/pharmacy/counter'
    );
  });
});

describe('pharmacist queue status (DEV-1071)', () => {
  it('shows the decision in force: a line signed and then refused reads refused', () => {
    queue.items = [
      {
        id: 'review-1',
        requestedByUserId: 'seller',
        release: 'refused',
        line: {
          directions: 'One capsule three times a day',
          medicine: { productName: 'Amoxicillin' },
          prescription: {
            prescriber: { id: 'prescriber-1', name: 'Dr Synthetic' },
            patient: { displayName: 'Synthetic patient' },
          },
        },
        decisions: [
          { id: 'decision-1', kind: 'SIGN', reason: null },
          { id: 'decision-2', kind: 'REFUSE', reason: 'Interacts with current medicines.' },
        ],
      },
    ];
    render(<PharmacistQueueConsole />);

    const pill = screen
      .getAllByText('refused')
      .find((node) => node.getAttribute('data-slot') === 'status-pill');
    expect(pill).toHaveAttribute('data-tone', 'danger');
    expect(screen.queryByText('signed')).not.toBeInTheDocument();
  });
});
