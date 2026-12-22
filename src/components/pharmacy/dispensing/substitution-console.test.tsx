import { selectFieldControl } from '@/lib/testing/select-field';
import { QueryClient, QueryClientProvider, useMutation } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  canViewPatients: false,
  canRecord: false,
  record: vi.fn<() => Promise<void>>(),
}));

function line(patient: { id: string; displayName: string } | null, second = false) {
  return {
    id: second ? 'review-2' : 'review-1',
    prescriptionLineId: second ? 'rx-line-2' : 'rx-line',
    saleLineId: second ? 'sale-line-2' : 'sale-line',
    saleId: second ? 'bill-2' : 'bill-1',
    billReference: second
      ? 'North · Receipt unissued · Opened 2026-12-01 09:00:00.000 UTC'
      : 'North · Receipt 417',
    saleLineNumber: second ? 1 : 3,
    line: {
      presentationId: 'tab-10',
      medicine: {
        productName: 'Medicine A',
        presentations: [{ id: 'alternate', presentation: 'Alternate tablet' }],
      },
      presentation: { id: 'tab-10', presentation: 'Tablet 10mg' },
      prescription: { patient },
    },
  };
}

vi.mock('@/lib/trpc', () => ({
  trpc: {
    pharmacyDispensing: {
      substitutionWorkspace: {
        useQuery: () => ({
          isLoading: false,
          error: null,
          data: {
            canRecord: h.canRecord,
            canViewPatients: h.canViewPatients,
            lines: [
              line(h.canViewPatients ? { id: 'patient-1', displayName: 'Patient One' } : null),
              line(null, true),
            ],
          },
        }),
      },
      recordSubstitution: {
        useMutation: () => useMutation({ mutationFn: h.record }),
      },
    },
  },
}));

import { SubstitutionConsole } from './substitution-console';

function renderConsole() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <SubstitutionConsole />
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  h.canRecord = false;
  h.record.mockReset();
});

describe('QA-7 substitution screen patient records', () => {
  it('hides patient records from a caller without the patient-record permission', () => {
    h.canViewPatients = false;

    renderConsole();

    expect(
      screen.getByRole('option', {
        hidden: true,
        name: 'North · Receipt 417 · Line 3 · Medicine A · Tablet 10mg',
      })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('option', { hidden: true, name: 'Select medicine' })
    ).toBeInTheDocument();
    expect(screen.queryByText(/Patient One/)).not.toBeInTheDocument();
    expect(screen.getByText(/Patient names are hidden/)).toBeInTheDocument();
  });

  it('shows the patient name to a holder of the patient-record permission', () => {
    h.canViewPatients = true;

    renderConsole();

    expect(
      screen.getByRole('option', {
        hidden: true,
        name: 'Patient One · North · Receipt 417 · Line 3 · Medicine A · Tablet 10mg',
      })
    ).toBeInTheDocument();
    expect(screen.queryByText(/Patient names are hidden/)).not.toBeInTheDocument();
  });
});

function selectField(label: string) {
  return selectFieldControl(screen.getByRole('combobox', { name: label }));
}

it('clears all substitution evidence when the pharmacist switches bill lines', () => {
  h.canRecord = true;
  renderConsole();
  const choose = (value: string) =>
    fireEvent.change(selectField('Prescription line'), { target: { value } });
  choose('review-1');
  fireEvent.change(selectField('Supplied presentation'), { target: { value: 'alternate' } });
  const fields = ['Equivalence basis', 'Governing rule reference', 'Patient communication'];
  for (const label of fields) {
    fireEvent.change(screen.getByLabelText(label), { target: { value: `Synthetic A: ${label}` } });
    expect(screen.getByLabelText(label)).toHaveValue(`Synthetic A: ${label}`);
  }
  fireEvent.click(screen.getByRole('checkbox'));
  expect(selectField('Supplied presentation')).toHaveValue('alternate');
  expect(screen.getByRole('button', { name: 'Record substitution' })).toBeEnabled();

  choose('review-2');
  expect(selectField('Supplied presentation')).toHaveValue('');
  for (const label of fields) expect(screen.getByLabelText(label)).toHaveValue('');
  expect(screen.getByRole('checkbox')).not.toBeChecked();
  expect(screen.getByRole('button', { name: 'Record substitution' })).toBeDisabled();
});

it('names the form with the receipt, bill line number and medicine without exposing database IDs', () => {
  h.canRecord = true;
  const { container } = renderConsole();
  fireEvent.change(selectField('Prescription line'), { target: { value: 'review-1' } });
  expect(screen.getByRole('form')).toHaveAccessibleName(
    'North · Receipt 417 · Line 3 · Medicine A'
  );
  fireEvent.change(selectField('Prescription line'), { target: { value: 'review-2' } });
  expect(screen.getByRole('form')).toHaveAccessibleName(
    'North · Receipt unissued · Opened 2026-12-01 09:00:00.000 UTC · Line 1 · Medicine A'
  );
  expect(container.textContent).not.toMatch(/bill-[12]|sale-line|rx-line|review-[12]/);
});

it.each(['success', 'error'] as const)(
  'keeps the bill line selected until a save reports %s',
  async (outcome) => {
    h.canRecord = true;
    let finish!: () => void;
    h.record.mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          finish =
            outcome === 'success' ? resolve : () => reject(new Error('Synthetic save refused'));
        })
    );
    renderConsole();
    const selector = screen.getByRole('combobox', { name: 'Prescription line' });
    fireEvent.change(selectFieldControl(selector), { target: { value: 'review-1' } });
    fireEvent.change(selectField('Supplied presentation'), { target: { value: 'alternate' } });
    for (const label of ['Equivalence basis', 'Governing rule reference', 'Patient communication'])
      fireEvent.change(screen.getByLabelText(label), { target: { value: `Synthetic ${label}` } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Record substitution' }));

    await screen.findByRole('button', { name: 'Recording…' });
    expect(selector).toBeDisabled();
    expect(selectFieldControl(selector)).toHaveValue('review-1');
    finish();
    const message =
      outcome === 'success' ? 'Substitution evidence recorded.' : 'Synthetic save refused';
    expect(await screen.findByText(message)).toBeVisible();
    await waitFor(() => expect(selector).toBeEnabled());
    fireEvent.change(selectFieldControl(selector), { target: { value: 'review-2' } });
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Patient communication')).toHaveValue('');
  }
);
