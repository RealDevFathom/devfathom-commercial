import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { QueueActions } from './queue-actions';

describe('QueueActions', () => {
  it('blocks the requester without assuming their role', () => {
    render(<QueueActions canApprove={false} onAction={vi.fn()} />);
    expect(screen.getByRole('note').textContent).toMatch(/cannot approve or sign/i);
    expect(screen.getByRole('note')).toHaveTextContent('Ask another pharmacist');
    expect(screen.getByRole('note').textContent).not.toMatch(/cashier|segregation of duties/i);
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign' })).toBeNull();
  });

  it('allows a later safety refusal only as a deliberate update, without another signature', async () => {
    const onAction = vi.fn();
    render(<QueueActions canApprove release="signed" onAction={onAction} />);
    expect(screen.queryByRole('button', { name: /^(Sign|Refuse)$/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add a clinical update' }));
    expect(screen.queryByRole('button', { name: 'Sign' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refuse' }));
    const confirm = screen.getByRole('button', { name: 'Confirm refuse' });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Refusal reason'), {
      target: { value: 'New interaction reported.' },
    });
    fireEvent.click(confirm);
    expect(onAction).toHaveBeenCalledWith('REFUSE', 'New interaction reported.');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Refuse' })).toBeNull());
  });

  it('keeps signed items read-only for the requester', () => {
    render(<QueueActions canApprove={false} release="signed" onAction={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('No further signature is needed');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('requires a reason before an override can be confirmed', () => {
    render(<QueueActions canApprove onAction={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Override' }));
    expect(screen.getByRole('button', { name: 'Confirm override' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Override reason'), {
      target: { value: 'Documented emergency supply' },
    });
    expect(screen.getByRole('button', { name: 'Confirm override' })).toBeEnabled();
  });

  it('requires every counselling step before recording counsel', () => {
    render(<QueueActions canApprove onAction={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Counsel' }));
    const confirm = screen.getByRole('button', { name: 'Confirm counsel' });
    expect(confirm).toBeDisabled();
    for (const checkbox of screen.getAllByRole('checkbox')) fireEvent.click(checkbox);
    expect(confirm).toBeEnabled();
  });
});
