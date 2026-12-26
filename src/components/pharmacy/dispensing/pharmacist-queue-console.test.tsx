import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const queue = vi.hoisted(() => ({ items: [] as unknown[], invalidate: vi.fn(), decide: vi.fn() }));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ pharmacyDispensing: { reviewQueue: { invalidate: queue.invalidate } } }),
    pharmacyDispensing: {
      reviewQueue: {
        useQuery: () => ({
          isLoading: false,
          error: null,
          data: { items: queue.items, currentUserId: 'user' },
        }),
      },
      decideReview: { useMutation: () => ({ mutateAsync: queue.decide }) },
    },
  },
}));

import { PharmacistQueueConsole } from './pharmacist-queue-console';

afterEach(() => {
  cleanup();
  queue.items = [];
  vi.clearAllMocks();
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
  const signed = {
    id: 'review-signed',
    requestedByUserId: 'seller',
    release: 'signed',
    awaitingReview: false,
    billStatus: 'OPEN',
    line: {
      directions: 'One capsule three times a day',
      medicine: { productName: 'Amoxicillin' },
      prescription: {
        prescriber: { id: 'prescriber-1', name: 'Dr Synthetic' },
        patient: { displayName: 'Synthetic patient' },
      },
    },
    decisions: [{ id: 'decision-1', kind: 'SIGN', reason: null }],
  };

  it('selects the oldest waiting line ahead of signed history and keeps the selection after signing', () => {
    const waiting = {
      ...signed,
      id: 'review-2',
      line: { ...signed.line, medicine: { productName: 'Second medicine' } },
      release: 'in review',
      awaitingReview: true,
      decisions: [],
    };
    const next = {
      ...waiting,
      id: 'review-3',
      line: { ...waiting.line, medicine: { productName: 'Third medicine' } },
    };
    queue.items = [signed, waiting, next];
    const view = render(<PharmacistQueueConsole />);
    const list = screen.getByRole('list', { name: 'Waiting' });
    const history = screen.getByRole('list', { name: 'Review history' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(list).not.toHaveTextContent('Amoxicillin');
    expect(history).toHaveTextContent('Amoxicillin');
    expect(history).toHaveTextContent('Open bill');
    expect(screen.getByRole('heading', { name: 'Second medicine' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign' })).toBeEnabled();
    queue.items = [signed, { ...signed, id: waiting.id, line: waiting.line }, next];
    view.rerender(<PharmacistQueueConsole />);
    expect(list).not.toHaveTextContent('Second medicine');
    expect(
      within(history).getByRole('button', { name: /signed.*Second medicine/ })
    ).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('heading', { name: 'Second medicine' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /^(Sign|Refuse)$/ })).toBeNull();
    fireEvent.click(within(list).getByRole('button', { name: /Third medicine/ }));
    expect(screen.getByRole('heading', { name: 'Third medicine' })).toBeVisible();
  });

  it('shows history with the bill status when nothing needs review', () => {
    queue.items = [{ ...signed, billStatus: 'COMPLETED' }];
    render(<PharmacistQueueConsole />);
    expect(screen.getByText('No reviews waiting.')).toBeVisible();
    expect(screen.getByRole('list', { name: 'Review history' })).toHaveTextContent(
      'Completed bill'
    );
    expect(screen.queryByRole('button', { name: 'Sign' })).toBeNull();
  });

  it('does not offer another decision on stale data after the server accepted the signature', async () => {
    queue.items = [{ ...signed, release: 'in review', awaitingReview: true, decisions: [] }];
    queue.invalidate.mockRejectedValueOnce(new Error('Disconnected'));
    render(<PharmacistQueueConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm sign' }));
    expect(await screen.findByText(/Decision recorded. Reload the queue/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Refuse' })).toBeDisabled();
    expect(queue.decide).toHaveBeenCalledOnce();
  });

  it('shows the decision in force: a line signed and then refused reads refused', () => {
    queue.items = [
      {
        ...signed,
        release: 'refused',
        awaitingReview: true,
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
    expect(screen.getByRole('list', { name: 'Waiting' })).toHaveTextContent('refused');
    expect(screen.getByRole('button', { name: 'Override' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Sign' })).toBeNull();
  });
});
