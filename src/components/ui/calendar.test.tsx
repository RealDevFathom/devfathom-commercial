import { act, fireEvent, render, screen } from '@testing-library/react';
import { enUS } from 'date-fns/locale';
import { expect, it, vi } from 'vitest';
import { Calendar } from './calendar';

it('keeps the month grid styled and moves keyboard focus to the next enabled day', () => {
  const selected = new Date(2026, 10, 15);
  const onSelect = vi.fn();
  render(
    <Calendar
      mode="single"
      locale={enUS}
      defaultMonth={selected}
      selected={selected}
      onSelect={onSelect}
      disabled={new Date(2026, 10, 16)}
    />
  );
  const grid = screen.getByRole('grid');
  expect(grid).toHaveClass('w-full', 'border-collapse');
  const start = screen.getByRole('button', { name: /November 15/ });
  expect(screen.getByRole('button', { name: /November 16/ })).toBeDisabled();
  act(() => start.focus());
  fireEvent.keyDown(start, { key: 'ArrowRight' });
  const next = screen.getByRole('button', { name: /November 17/ });
  expect(next).toHaveFocus();
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.click(next);
  expect(onSelect.mock.calls[0][0]).toEqual(new Date(2026, 10, 17));
});
