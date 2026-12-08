import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MEDICINE_IMPORT_TEMPLATE_NOTE } from '@/lib/pharmacy/migration/import-template';
import { MedicineImportTemplate } from './medicine-import-template';

afterEach(cleanup);

describe('medicine import template wording', () => {
  it('does not promise opening stock and points to the stock import', () => {
    const { container } = render(<MedicineImportTemplate />);
    expect(container.textContent).not.toContain('with prices, pack size and opening stock');
    expect(MEDICINE_IMPORT_TEMPLATE_NOTE).toContain(
      'Stock is loaded in a second step, Import opening stock'
    );
    expect(screen.getByRole('link', { name: 'Import opening stock' })).toHaveAttribute(
      'href',
      '/pharmacy/inventory/import'
    );
  });
});
