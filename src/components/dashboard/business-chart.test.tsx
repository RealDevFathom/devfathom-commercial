import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ResponsiveContainer } from 'recharts';
import { expect, it, vi } from 'vitest';
import { BusinessChart } from './business-chart';

it('gives keyboard users the same selectable zero and unknown chart values', () => {
  const select = vi.fn();
  render(
    <BusinessChart
      title="Daily sales"
      points={[
        { label: 'Monday', value: 0 },
        { label: 'Tuesday', value: null },
      ]}
      empty="No sales"
      format={String}
      onSelect={select}
    />
  );
  fireEvent.click(screen.getByText('Chart values and details'));
  fireEvent.click(screen.getByRole('button', { name: 'Monday' }));
  expect(select).toHaveBeenCalledWith({ label: 'Monday', value: 0 });
  expect(screen.getByText('Unavailable')).toBeVisible();
});

it('preserves the dashboard comparison and its screen-reader table', () => {
  render(
    <BusinessChart
      title="Dashboard receipts"
      points={[{ label: 'Monday', value: 100, previous: null }]}
      empty="No receipts"
      comparison
      format={String}
    />
  );
  expect(screen.getByRole('table', { name: 'Dashboard receipts' })).toHaveClass('sr-only');
  expect(screen.getByRole('columnheader', { name: 'Previous 30 days' })).toBeInTheDocument();
  expect(screen.getByText('No recorded value')).toBeInTheDocument();
});

it('selects the clicked bar once without a hover and with a stale hover', async () => {
  const select = vi.fn();
  const points = [
    { label: 'Monday', value: 10 },
    { label: 'Tuesday', value: null },
    { label: 'Wednesday', value: 20 },
  ];
  const { container } = render(
    // Give the nested chart a fixed size without relying on layout in jsdom.
    <ResponsiveContainer width={600} height={224}>
      <BusinessChart
        title="Daily sales"
        points={points}
        empty="No sales"
        format={String}
        onSelect={select}
      />
    </ResponsiveContainer>
  );
  const bars = container.querySelectorAll('.recharts-bar-rectangle path');
  expect(bars).toHaveLength(2);
  function center(bar: Element) {
    return {
      clientX: Number(bar.getAttribute('x')) + Number(bar.getAttribute('width')) / 2,
      clientY: Number(bar.getAttribute('y')) + Number(bar.getAttribute('height')) / 2,
    };
  }

  fireEvent.click(bars[1], center(bars[1]));
  expect.soft(select.mock.calls).toEqual([[points[2]]]);
  select.mockClear();

  fireEvent.mouseMove(bars[1], center(bars[1]));
  await waitFor(() =>
    expect(container.querySelector('.recharts-tooltip-label')).toHaveTextContent('Wednesday')
  );
  fireEvent.click(bars[0], center(bars[0]));
  expect(select.mock.calls).toEqual([[points[0]]]);
});

it('selects the clicked line dot once and keeps previous-period clicks separate', async () => {
  const select = vi.fn();
  const selectPrevious = vi.fn();
  const points = [
    { label: 'Monday', value: 10, previous: 7, previousKey: 'Last Monday' },
    { label: 'Tuesday', value: null, previous: 6, previousKey: 'Last Tuesday' },
    { label: 'Wednesday', value: 0, previous: 5, previousKey: 'Last Wednesday' },
  ];
  const { container } = render(
    <ResponsiveContainer width={600} height={224}>
      <BusinessChart
        title="Daily sales"
        points={points}
        empty="No sales"
        format={String}
        line
        comparison
        onSelect={select}
        onSelectPrevious={selectPrevious}
      />
    </ResponsiveContainer>
  );
  const dots = container.querySelectorAll('.recharts-line-dots circle');
  expect(dots).toHaveLength(2);
  function center(dot: Element) {
    return {
      clientX: Number(dot.getAttribute('cx')),
      clientY: Number(dot.getAttribute('cy')),
    };
  }

  fireEvent.click(dots[1], center(dots[1]));
  expect.soft(select.mock.calls).toEqual([[points[2]]]);
  expect(selectPrevious).not.toHaveBeenCalled();
  select.mockClear();

  fireEvent.mouseMove(dots[1], center(dots[1]));
  await waitFor(() =>
    expect(container.querySelector('.recharts-tooltip-label')).toHaveTextContent('Wednesday')
  );

  // Wednesday's previous value is above the current zero.
  const activeDots = Array.from(container.querySelectorAll('.recharts-active-dot circle'));
  expect(activeDots).toHaveLength(2);
  const [previous, current] = activeDots.sort((a, b) => center(a).clientY - center(b).clientY);
  fireEvent.click(current, center(current));
  expect(select.mock.calls).toEqual([[points[2]]]);
  expect(selectPrevious).not.toHaveBeenCalled();
  select.mockClear();

  fireEvent.click(previous, center(previous));
  expect(selectPrevious.mock.calls).toEqual([[points[2]]]);
  expect(select).not.toHaveBeenCalled();

  // Click Monday while the chart still shows Wednesday's tooltip.
  fireEvent.click(dots[0], center(dots[0]));
  expect(select.mock.calls).toEqual([[points[0]]]);
  expect(selectPrevious).toHaveBeenCalledTimes(1);
});
