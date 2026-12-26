import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { performOfficeAction } from '../actions';
import { OperationForm } from './operation-form';

vi.mock('../actions', () => ({
  performOfficeAction: vi.fn(),
  reviewWithdrawal: vi.fn(),
  searchOfficeRecords: vi.fn(),
}));
const perform = vi.mocked(performOfficeAction);
beforeEach(() => {
  perform.mockReset();
});

const payroll = {
  officeKey: 'services',
  actionKey: 'sign-payroll-export',
  label: 'Sign and release',
  open: true,
  fields: [{ name: 'reference', label: 'Pending release reference', required: true }],
  selection: { reference: 'REF-001' },
};
it('preserves the download when a successful signature removes the pending record', async () => {
  perform.mockResolvedValue({
    ok: true,
    message: 'Completed.',
    download: { name: 'payroll.csv', content: 'data', mimeType: 'text/csv' },
  });
  const { rerender } = render(<OperationForm {...payroll} />);
  fireEvent.click(screen.getByRole('button', { name: 'Sign and release' }));
  await screen.findByText('Completed.');
  rerender(<OperationForm {...payroll} selection={undefined} stale />);
  expect(screen.getByRole('button', { name: 'Download payroll.csv' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Sign and release' })).toBeNull();
  expect(screen.queryByText(/record changed/)).toBeNull();
  expect(perform).toHaveBeenCalledTimes(1);
});
it('does not activate a stale direct link', () => {
  render(<OperationForm {...payroll} selection={undefined} stale />);
  expect(screen.getByRole('status')).toHaveTextContent(/record changed/);
  expect(screen.queryByRole('button')).toBeNull();
});
it('makes a new preview mandatory after editing either statement input', async () => {
  perform
    .mockResolvedValueOnce({ ok: true, message: 'Completed.', previewToken: 'first' })
    .mockResolvedValueOnce({ ok: true, message: 'Completed.', previewToken: 'second' })
    .mockResolvedValueOnce({ ok: true, message: 'Completed.', previewToken: 'third' })
    .mockResolvedValueOnce({ ok: true, message: 'Completed.' });
  render(
    <OperationForm
      open
      officeKey="finance"
      actionKey="statement"
      label="Import"
      fields={[
        { name: 'provider', label: 'Provider' },
        { name: 'lines', label: 'Lines', type: 'textarea' },
      ]}
    />
  );
  const button = () => screen.getByRole('button', { name: 'Preview bank statement' });
  const provider = screen.getByLabelText('Provider'),
    lines = screen.getByLabelText('Lines');
  const file = screen.getByLabelText('Load a CSV file');
  fireEvent.change(file, { target: { files: [new File(['x'.repeat(250001)], 'big.csv')] } });
  expect(file).toHaveAccessibleDescription('Choose a file up to 250 KB.');
  expect(button()).toBeDisabled();
  fireEvent.change(provider, { target: { value: 'Bank A' } });
  fireEvent.change(lines, { target: { value: 'First line' } });
  for (const [field, value] of [
    [provider, 'Bank B'],
    [lines, 'Changed line'],
  ] as const) {
    fireEvent.click(button());
    await screen.findByRole('button', { name: 'Import' });
    fireEvent.change(field, { target: { value } });
    expect(button()).toBeEnabled();
  }
  fireEvent.click(button());
  fireEvent.click(await screen.findByRole('button', { name: 'Import' }));
  await waitFor(() => expect(perform).toHaveBeenCalledTimes(4));
  const calls = perform.mock.calls;
  expect(calls.map((call) => call[1])).toEqual([
    'preview-statement',
    'preview-statement',
    'preview-statement',
    'statement',
  ]);
  expect(calls[3][3].get('previewToken')).toBe('third');
  expect(calls[3][3].get('provider')).toBe('Bank B');
  await screen.findByText('Completed.');
});
