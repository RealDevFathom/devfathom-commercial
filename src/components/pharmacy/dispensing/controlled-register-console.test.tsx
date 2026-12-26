import { selectFieldControl } from '@/lib/testing/select-field';
import { EntitlementsProvider } from '@/components/entitlements-provider';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Branch = { id: string; name: string };

const h = vi.hoisted(() => ({
  branches: {
    isLoading: false,
    error: null,
    data: undefined as undefined | Branch[],
  },
  registerInputs: [] as Array<{ input: { branchId: string }; enabled: boolean }>,
  entries: [] as unknown[],
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    pharmacySafety: {
      branches: { useQuery: () => h.branches },
      controlledRegister: {
        useQuery: (input: { branchId: string }, options: { enabled: boolean }) => {
          h.registerInputs.push({ input, enabled: options.enabled });
          return options.enabled
            ? { isLoading: false, error: null, data: { entries: h.entries }, refetch: vi.fn() }
            : { isLoading: false, error: null, data: undefined, refetch: vi.fn() };
        },
      },
      controlledPharmacists: { useQuery: () => ({ data: [] }) },
      recordCorrection: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
    },
  },
}));

import { installFakePrintWindows } from '@/lib/testing/print-window';
import { ControlledRegisterConsole } from './controlled-register-console';

const entry = {
  id: 'entry-1',
  serial: 1,
  createdAt: new Date('2026-11-01T06:00:00Z'),
  entryKind: 'SALE',
  emergency: false,
  balanceDelta: -2,
  runningBalance: 8,
  quantityCanonicalUnits: 2,
  batchNumber: 'B-100',
  inventoryLotId: 'lot-1',
  witnessName: 'Pharmacist Ayesha',
  signatureRef: 'sig',
  correctionReason: null,
  correctsEntryId: null,
  patientAddress: null,
  counterpartyName: null,
  prescriberName: null,
  prescriberRegNo: null,
  manufacturer: null,
  medicine: { productName: 'Register Tablet 5mg', manufacturer: 'Maker' },
  patient: { displayName: 'Patient One', cnic: '35202-*****-1' },
  prescriber: null,
  prescription: null,
  rxSerialWritten: false,
  line: null,
  correctsEntry: null,
  refEntry: null,
  incidents: [],
};

beforeEach(() => {
  h.branches = { isLoading: false, error: null, data: undefined };
  h.registerInputs = [];
  h.entries = [entry];
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('DEV-672 controlled register branch list', () => {
  it('shows a loading state, not a "No branch" picker, while branches load', () => {
    h.branches = { isLoading: true, error: null, data: undefined };

    render(<ControlledRegisterConsole />);

    expect(screen.getByRole('heading', { name: 'Loading branches' })).toBeInTheDocument();
    expect(screen.queryByText('No branch')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /Branch/ })).not.toBeInTheDocument();
    expect(h.registerInputs.every((call) => !call.enabled)).toBe(true);
  });

  it('explains an unassigned user and points to branch assignments', () => {
    h.branches = { isLoading: false, error: null, data: [] };

    render(<ControlledRegisterConsole />);

    expect(
      screen.getByRole('heading', { name: 'No branch is assigned to you' })
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Branch assignments' })).toHaveAttribute(
      'href',
      '/pharmacy/settings/branches'
    );
    expect(screen.queryByText('No branch')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /Branch/ })).not.toBeInTheDocument();
    expect(h.registerInputs.every((call) => !call.enabled)).toBe(true);
    expect(screen.getByRole('button', { name: 'Print register' })).toBeDisabled();
  });

  it('picks the only branch automatically and shows its register entries', () => {
    h.branches = { isLoading: false, error: null, data: [{ id: 'br-1', name: 'Gulberg' }] };

    render(<ControlledRegisterConsole />);

    expect(screen.queryByRole('combobox', { name: /Branch/ })).not.toBeInTheDocument();
    expect(screen.getByText('Gulberg')).toBeInTheDocument();
    expect(h.registerInputs.at(-1)).toEqual({ input: { branchId: 'br-1' }, enabled: true });
    const table = screen.getByRole('region', { name: 'Controlled medicine register' });
    expect(within(table).getByText('Register Tablet 5mg')).toBeInTheDocument();
    expect(within(table).getByText('Patient One')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Print register' })).toBeEnabled();
  });

  it('offers a picker without a "No branch" option when there are several branches', () => {
    h.branches = {
      isLoading: false,
      error: null,
      data: [
        { id: 'br-1', name: 'Gulberg' },
        { id: 'br-2', name: 'Johar Town' },
      ],
    };

    render(<ControlledRegisterConsole />);

    const picker = screen.getByRole('combobox', { name: /Branch/ });
    expect(
      within(selectFieldControl(picker))
        .getAllByRole('option', { hidden: true })
        .map((option) => option.textContent)
    ).toEqual(['Gulberg', 'Johar Town']);
    expect(h.registerInputs.at(-1)?.input).toEqual({ branchId: 'br-1' });

    fireEvent.change(selectFieldControl(picker), { target: { value: 'br-2' } });

    expect(h.registerInputs.at(-1)).toEqual({ input: { branchId: 'br-2' }, enabled: true });
  });

  it('identifies the outgoing supplier and original purchase on the mobile register card', () => {
    h.branches = { isLoading: false, error: null, data: [{ id: 'br-1', name: 'Gulberg' }] };
    h.entries = [
      {
        ...entry,
        serial: 3,
        entryKind: 'RETURN_TO_SUPPLIER',
        sourcePurchase: { serial: 1 },
        patient: null,
        counterpartyName: 'Test supplier',
        quantityCanonicalUnits: 80,
        balanceDelta: -80,
        runningBalance: 0,
      },
    ];
    render(<ControlledRegisterConsole />);
    const card = screen.getByRole('article');
    expect(card).toHaveTextContent('Returned to supplier · purchase 1');
    expect(card).toHaveTextContent('Test supplier');
    expect(card).toHaveTextContent('balance 0');
  });

  it.each([
    ['Asia/Karachi', '3 Sep 2026, 4:47 PM PKT', '1 Nov 2026, 11:00 AM PKT'],
    ['UTC', '3 Sep 2026, 11:47 AM UTC', '1 Nov 2026, 6:00 AM UTC'],
  ])(
    'shows both late-entry dates in the %s workspace time zone',
    (timeZone, dispatchDate, entryDate) => {
      h.branches = { isLoading: false, error: null, data: [{ id: 'br-1', name: 'Gulberg' }] };
      h.entries = [
        {
          ...entry,
          entryKind: 'RETURN_TO_SUPPLIER',
          sourcePurchase: { serial: 1 },
          lateDispatchAt: new Date('2026-09-03T11:47:00Z'),
          sentByName: 'Sending pharmacist',
          recordedByName: 'Recording owner',
          supplierReturnReason: 'Checked old dispatch',
        },
      ];
      render(
        <EntitlementsProvider value={{ timeZone } as never}>
          <ControlledRegisterConsole />
        </EntitlementsProvider>
      );
      expect(screen.getByRole('table')).not.toHaveTextContent('PIN witnessed');
      expect(screen.getByRole('article')).toHaveTextContent(
        `Recorded late, no witness · Sent by Sending pharmacist on ${dispatchDate} · Recorded by Recording owner on ${entryDate} · Reason: Checked old dispatch`
      );
      expect(screen.getByRole('table')).toHaveTextContent(
        `Recorded late, no witness · Sent by Sending pharmacist on ${dispatchDate} · Recorded by Recording owner on ${entryDate} · Reason: Checked old dispatch`
      );
    }
  );

  it('identifies suppliers and patients on cards, in the table and in the branch printout', async () => {
    h.branches = { isLoading: false, error: null, data: [{ id: 'br-1', name: 'Gulberg' }] };
    const purchase = {
      ...entry,
      id: 'purchase',
      entryKind: 'PURCHASE',
      patient: null,
      counterpartyName: 'Test Wholesaler',
      quantityCanonicalUnits: 10,
      balanceDelta: 10,
      runningBalance: 10,
    };
    h.entries = [
      purchase,
      { ...entry, serial: 2 },
      {
        ...purchase,
        id: 'correction',
        serial: 3,
        entryKind: 'CORRECTION',
        correctsEntry: { serial: 1 },
        correctsEntryId: purchase.id,
        correctionReason: 'Delivery recount',
        quantityCanonicalUnits: 9,
        balanceDelta: -1,
        runningBalance: 7,
      },
    ];
    const windows = installFakePrintWindows();

    render(<ControlledRegisterConsole />);
    const [incoming, sale, correction] = screen.getAllByRole('article');
    expect(incoming).toHaveTextContent('Purchase');
    expect(incoming).toHaveTextContent('Supplier Test Wholesaler');
    expect(sale).toHaveTextContent('Patient Patient One');
    expect(correction).toHaveTextContent('Correction of 1');
    expect(correction).toHaveTextContent('Delivery recount');
    expect(correction).toHaveTextContent('Supplier Test Wholesaler');
    const table = screen.getByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Patient or supplier' })).toBeVisible();
    expect(within(table).getAllByRole('cell', { name: /Supplier Test Wholesaler/ })).toHaveLength(
      2
    );
    expect(within(table).getByRole('cell', { name: /Patient Patient One/ })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Print register' }));

    expect(windows.open).toHaveBeenCalledOnce();
    await waitFor(() => expect(windows.last().printRequests()).toBe(1));
    // DEV-973: the isolated window prints itself; this page never calls print() on it.
    expect(windows.last().proxy.print).not.toHaveBeenCalled();
    const popup = windows.last().document()!;
    expect(popup.querySelector('h1')?.textContent).toBe('Controlled medicine register');
    expect(popup.body.textContent).toContain('Gulberg');
    expect(popup.querySelector('table')?.textContent).toContain('Register Tablet 5mg');
    expect(popup.querySelector('thead')?.textContent).toContain('Patient or supplier');
    const rows = popup.querySelectorAll('tbody tr');
    expect(rows[0]?.textContent).toContain('Supplier Test Wholesaler');
    expect(rows[1]?.textContent).toContain('Patient Patient One');
    expect(rows[2]?.textContent).toContain('Supplier Test Wholesaler');
    expect(screen.queryByText(/Allow the print window/)).not.toBeInTheDocument();
  });
});

it.each([
  ['Asia/Karachi', '2 Nov 2026'],
  ['UTC', '1 Nov 2026'],
])('shows the register entry on the %s clock', (timeZone, date) => {
  h.branches = { isLoading: false, error: null, data: [{ id: 'br-1', name: 'Main' }] };
  h.entries = [{ ...entry, createdAt: new Date('2026-11-02T00:30:00+05:00') }];
  const { container } = render(
    <EntitlementsProvider value={{ timeZone } as never}>
      <ControlledRegisterConsole />
    </EntitlementsProvider>
  );
  expect(container).toHaveTextContent(date);
});

describe('QA pack 05: controlled register control sizes', () => {
  it('uses the shared 44 px control size, never h-9', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(
      'src/components/pharmacy/dispensing/controlled-register-console.tsx',
      'utf8'
    );
    expect(source).not.toMatch(/\bh-9\b/);
  });
});
