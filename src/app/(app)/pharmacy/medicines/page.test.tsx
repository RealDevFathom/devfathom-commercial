import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  context: vi.fn(),
  can: vi.fn(),
  staged: vi.fn(),
  workbench: vi.fn(),
  health: [
    {
      id: 'manual-file',
      label: 'Fixture connector',
      enabled: true,
      status: 'READY',
      detail: 'Ready for a file',
    },
  ],
}));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.context }));
vi.mock('@/lib/abac', () => ({
  can: mocks.can,
  subjectFromSession: (user: { id: string; role: string }) => user,
}));
vi.mock('@/components/pharmacy/staged-medicine-catalogue', () => ({
  StagedMedicineCatalogue: mocks.staged,
}));
vi.mock('@/components/pharmacy/medicine-reference-workbench', () => ({
  MedicineReferenceWorkbench: mocks.workbench,
}));
vi.mock('@/components/pharmacy/add-medicine-form', () => ({
  AddMedicineForm: () => <div>Add medicine form</div>,
}));
vi.mock('@/components/pharmacy/catalogue-approval-queue', () => ({
  CatalogueApprovalQueue: () => <div>Catalog approval queue</div>,
}));
vi.mock('@/lib/pharmacy/licensed-reference-connectors', () => ({
  medicineConnectorHealth: () => mocks.health,
}));

import MedicinePage from './page';

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.staged.mockResolvedValue(<div>Staged catalog</div>);
  mocks.workbench.mockReturnValue(
    <div>
      Existing workbench
      <input aria-label="Connector draft" />
    </div>
  );
});

function member(role: string) {
  mocks.context.mockResolvedValue({
    db: {},
    requestMeta: { ip: null },
    session: { user: { id: 'user_a', role } },
  });
}

describe('DEV-19 medicine page access', () => {
  it('lets a pharmacist reviewer who is not an administrator reach only the approval queue', async () => {
    member('EMPLOYEE');
    mocks.can.mockResolvedValue(true);
    render(await MedicinePage({}));
    expect(screen.getByRole('heading', { name: 'Catalog review', level: 1 })).toBeVisible();
    expect(screen.getByText('Catalog approval queue')).toBeVisible();
    expect(screen.queryByText('Medicine reference connectors', { selector: 'summary' })).toBeNull();
    expect(screen.queryByText('Existing workbench')).toBeNull();
    expect(screen.queryByText('Add medicine form')).toBeNull();
    expect(mocks.staged).not.toHaveBeenCalled();
    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user_a' }),
      'pharmacy:catalogue-review',
      undefined,
      expect.objectContaining({ db: {} })
    );
  });

  it('refuses a member without catalog review or administration', async () => {
    member('EMPLOYEE');
    mocks.can.mockResolvedValue(false);
    render(await MedicinePage({}));
    expect(
      screen.getByRole('heading', { name: 'You cannot open the medicine catalog' })
    ).toBeVisible();
    expect(screen.getByText('You cannot open the medicine catalog. Ask the owner.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to the Counter' })).toHaveAttribute(
      'href',
      '/pharmacy/counter'
    );
    expect(screen.queryByText('Catalog approval queue')).toBeNull();
    expect(screen.queryByText('Medicine reference connectors', { selector: 'summary' })).toBeNull();
    expect(mocks.workbench).not.toHaveBeenCalled();
    expect(mocks.staged).not.toHaveBeenCalled();
  });

  it('keeps the full admin catalog and mounts the workbench only on first open', async () => {
    member('ADMIN');
    render(await MedicinePage({}));
    expect(screen.getByText('Staged catalog')).toBeVisible();
    expect(screen.getByText('Catalog approval queue')).toBeVisible();
    expect(screen.getByText('Add medicine form')).toBeVisible();
    expect(mocks.can).not.toHaveBeenCalled();

    const summary = screen.getByText('Medicine reference connectors', { selector: 'summary' });
    const details = summary.closest('details')!;
    expect(details.open).toBe(false);
    expect(mocks.workbench).not.toHaveBeenCalled();
    expect(screen.queryByText('Existing workbench')).toBeNull();

    // jsdom queues the native toggle. Await each event so a rapid reopen cannot coalesce it.
    async function toggle() {
      await act(async () => {
        const toggled = new Promise<void>((resolve) => {
          details.addEventListener('toggle', () => resolve(), { once: true });
        });
        fireEvent.click(summary);
        await toggled;
      });
    }

    await toggle();
    expect(details.open).toBe(true);
    expect(await screen.findByText('Existing workbench')).toBeVisible();
    expect(mocks.workbench.mock.calls[0]?.[0]).toMatchObject({ health: mocks.health });
    const draft = screen.getByRole('textbox', { name: 'Connector draft' });
    fireEvent.change(draft, { target: { value: 'Unsaved mapping' } });

    await toggle();
    expect(details.open).toBe(false);
    expect(draft).toBeInTheDocument();
    expect(draft).not.toBeVisible();

    await toggle();
    expect(details.open).toBe(true);
    expect(screen.getByRole('textbox', { name: 'Connector draft' })).toBe(draft);
    expect(draft).toHaveValue('Unsaved mapping');
  });

  it('leaves the rest of the catalog available if the reference tools fail to load', async () => {
    member('ADMIN');
    vi.doMock('@/components/pharmacy/medicine-reference-workbench', () => {
      throw new Error('Reference chunk unavailable');
    });
    try {
      render(await MedicinePage({}));
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.click(screen.getByText('Medicine reference connectors', { selector: 'summary' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'The medicine reference tools could not load'
      );
      expect(screen.getByText('Staged catalog')).toBeVisible();
      expect(screen.getByText('Add medicine form')).toBeVisible();
    } finally {
      vi.doMock('@/components/pharmacy/medicine-reference-workbench', () => ({
        MedicineReferenceWorkbench: mocks.workbench,
      }));
    }
  });
});

it('loads the medicine review and staging clients without receipt or upload schemas', async () => {
  const loaded: string[] = [];
  // Next replaces server actions with references in the browser.
  vi.doMock('@/components/pharmacy/staged-medicine-creation-actions', () => ({}));
  vi.doMock('@/components/pharmacy/migration-staging-actions', () => ({}));
  vi.doMock('@/lib/pharmacy/counter-receipt', (load) => {
    loaded.push('counter-receipt');
    return load();
  });
  vi.doMock('@/lib/pharmacy/migration/staging-input', (load) => {
    loaded.push('staging-input');
    return load();
  });
  try {
    // Bypass the page's queue stub and follow both clients' real runtime imports.
    await vi.importActual('@/components/pharmacy/catalogue-approval-queue');
    await vi.importActual('@/components/pharmacy/migration-staging-form');
    expect(loaded).toEqual([]);
  } finally {
    vi.doUnmock('@/lib/pharmacy/counter-receipt');
    vi.doUnmock('@/lib/pharmacy/migration/staging-input');
    vi.doUnmock('@/components/pharmacy/staged-medicine-creation-actions');
    vi.doUnmock('@/components/pharmacy/migration-staging-actions');
  }

  const receipt = await import('@/lib/pharmacy/counter-receipt');
  expect(await vi.importActual('@/lib/pharmacy/receipt-number')).toMatchObject({
    formatMinor: receipt.formatMinor,
    formatMinorGrouped: receipt.formatMinorGrouped,
    localizeReceiptNumber: receipt.localizeReceiptNumber,
  });
  expect(receipt.formatMinorGrouped(-123_405, 'en')).toBe('-1,234.05');
  expect(receipt.formatMinorGrouped(-123_405, 'ur')).toBe('-۱٬۲۳۴٫۰۵');

  const staging = await import('@/lib/pharmacy/migration/staging-input');
  expect(await vi.importActual('@/lib/pharmacy/migration/staging-fields')).toMatchObject({
    STAGING_FIELDS: staging.STAGING_FIELDS,
    STAGING_MAX_ROWS: staging.STAGING_MAX_ROWS,
    STAGING_MAX_FILE_BYTES: staging.STAGING_MAX_FILE_BYTES,
    STAGING_MAX_UPLOAD_BYTES: staging.STAGING_MAX_UPLOAD_BYTES,
    STAGING_MAX_XLSX_EXPANDED_BYTES: staging.STAGING_MAX_XLSX_EXPANDED_BYTES,
  });
});
