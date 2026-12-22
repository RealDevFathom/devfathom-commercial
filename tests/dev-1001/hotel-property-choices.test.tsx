import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import Extras from '@/app/(app)/hotel/settings/extras/page';
import Journey from '@/app/(app)/hotel/settings/journey/page';
import MealPlans from '@/app/(app)/hotel/settings/meal-plans/page';
import Property from '@/app/(app)/hotel/settings/property/page';
import Rooms from '@/app/(app)/hotel/settings/rooms/page';
import Spaces from '@/app/(app)/hotel/settings/spaces/page';
import { selectFieldControl } from '@/lib/testing/select-field';

vi.mock('@/server/trpc', () => ({ createTRPCContext: async () => ({}) }));
vi.mock('@/server/routers/hotel-rates', () => ({ hotelRatesRouter: { createCaller: () => ({}) } }));
vi.mock('@/server/routers/hotel-property', () => {
  const choices = async () => ({
    properties: [
      { branchId: 'north', name: 'North Lodge' },
      { branchId: 'south', name: 'South Lodge' },
    ],
  });
  return {
    hotelPropertyRouter: {
      createCaller: () => ({
        extras: { properties: choices },
        access: { properties: choices, propertiesByCapability: choices },
      }),
    },
  };
});

afterEach(cleanup);

describe('Hotel settings property selectors', () => {
  it.each([
    ['extras', Extras],
    ['journey', Journey],
    ['meal-plans', MealPlans],
    ['property', Property],
    ['rooms', Rooms],
    ['spaces', Spaces],
  ] as const)('%s keeps the selected property in the GET form', async (section, SettingsPage) => {
    render(await SettingsPage({}));
    const field = screen.getByRole('combobox', { name: 'Property' });
    const form = field.closest('form')!;
    expect(form).toHaveAttribute('action', `/hotel/settings/${section}`);
    expect(form).toHaveAttribute('method', 'get');
    expect(selectFieldControl(field)).toBeRequired();
    expect(selectFieldControl(field)).toHaveValue('');
    expect(form.checkValidity()).toBe(false);

    act(() => field.focus());
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    const list = await screen.findByRole('listbox');
    const last = within(list).getByRole('option', { name: 'South Lodge' });
    await waitFor(() => expect(list).toContainElement(document.activeElement as HTMLElement));
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    await waitFor(() => expect(last).toHaveFocus());
    fireEvent.keyDown(last, { key: 'Enter' });
    // jsdom needs the default activation that a browser supplies for Enter.
    fireEvent.click(last, { detail: 0 });
    await waitFor(() => expect(field).toHaveTextContent('South Lodge'));
    expect(field).toHaveAccessibleName('Property');
    expect(form.checkValidity()).toBe(true);
    expect(new FormData(form).getAll('branchId')).toEqual(['south']);
  });
});
