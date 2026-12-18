import { render } from '@testing-library/react';
import { ComposedChart, ResponsiveContainer } from 'recharts';
import { expect, it, vi } from 'vitest';
import { BusinessChart } from './business-chart';

// jsdom cannot measure the loaded tick font. Check the space passed to Recharts.
vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ComposedChart: vi.fn(() => null),
}));

const dates = ['2026-06-01', '2026-06-02', '2026-06-10'];

it.each<[string, string[], boolean, number]>([
  ['multi-date line', dates, true, 36],
  ['single-date line', [dates[0]!], true, 12],
  ['date bars', dates, false, 12],
  ['weekday line', ['Monday', 'Tuesday'], true, 12],
  ['mixed labels', ['2026-06-01', 'Today', '2026-06-10'], true, 12],
])('reserves the right tick margin for %s', (_, labels, line, right) => {
  const chart = vi.mocked(ComposedChart).mockClear();
  const points = labels.map((label, i) => ({ label, value: i + 1 }));
  render(
    <ResponsiveContainer width={375} height={224}>
      <BusinessChart title="Sales" points={points} empty="No sales" format={String} line={line} />
    </ResponsiveContainer>
  );
  expect(chart.mock.lastCall?.[0].margin?.right).toBe(right);
});
