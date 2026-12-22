import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';

import { SelectField } from './form-controls';

it('keeps the native supplier picker and submits one eligible choice', () => {
  render(
    <form aria-label="Purchase order">
      <SelectField
        label="Supplier"
        name="supplierId"
        notice={null}
        emptyHint="No suppliers."
        options={[
          { value: 'approved', label: 'Approved supplier' },
          { value: 'lapsed', label: 'Lapsed supplier — not authorized', disabled: true },
        ]}
        required
      />
    </form>
  );
  const form = screen.getByRole<HTMLFormElement>('form', { name: 'Purchase order' });
  const supplier = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Supplier' });
  expect(supplier).toBeInstanceOf(HTMLSelectElement);
  expect(supplier).toBeRequired();
  expect(form.checkValidity()).toBe(false);

  supplier.focus();
  expect(supplier).toHaveFocus();
  const options = within(supplier);
  expect(options.getByRole('option', { name: 'Lapsed supplier — not authorized' })).toBeDisabled();
  const approved = options.getByRole<HTMLOptionElement>('option', { name: 'Approved supplier' });
  expect(approved).toBeEnabled();
  fireEvent.change(supplier, { target: { value: approved.value } });
  expect(supplier).toHaveDisplayValue('Approved supplier');
  expect(form.checkValidity()).toBe(true);
  expect(new FormData(form).getAll('supplierId')).toEqual(['approved']);
});
