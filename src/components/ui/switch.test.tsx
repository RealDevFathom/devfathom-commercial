import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';

import { Switch } from './switch';

it('uses the full input colour for the unchecked track and preserves focus when toggled', () => {
  render(<Switch aria-label="Notifications" />);
  const control = screen.getByRole('switch', { name: 'Notifications' });
  control.focus();
  expect(control).toHaveFocus();
  expect(control).toHaveAttribute('data-unchecked');
  expect(control).toHaveClass('data-unchecked:bg-input');
  expect(control.className).not.toMatch(/(?:^|:)data-unchecked:bg-input\//);
  expect(control.querySelector('[data-slot="switch-thumb"]')).toHaveClass(
    'dark:data-unchecked:bg-foreground'
  );
  fireEvent.click(control);
  expect(control).toBeChecked();
  expect(control).toHaveAttribute('data-checked');
  expect(control).toHaveClass('data-checked:bg-primary');
  expect(control).toHaveFocus();
});
