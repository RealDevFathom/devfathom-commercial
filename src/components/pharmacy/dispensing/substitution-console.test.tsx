import { selectFieldControl } from '@/lib/testing/select-field';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ canViewPatients: false, canRecord: false }));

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
        useMutation: () => ({ mutateAsync: vi.fn(), isPending: false, error: null }),
      },
    },
  },
}));

import { SubstitutionConsole } from './substitution-console';

afterEach(() => {
  cleanup();
  h.canRecord = false;
});

describe('QA-7 substitution screen patient records', () => {
  it('hides patient records from a caller without the patient-record permission', () => {
    h.canViewPatients = false;

    render(<SubstitutionConsole />);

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

    render(<SubstitutionConsole />);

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
  render(<SubstitutionConsole />);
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
  const { container } = render(<SubstitutionConsole />);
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
