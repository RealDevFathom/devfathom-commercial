import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ replace: vi.fn(), params: new URLSearchParams() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  usePathname: () => '/pharmacy/inventory',
  useSearchParams: () => mocks.params,
}));

import { LOT_SEARCH_DEBOUNCE_MS, LotSearch } from './lot-search';

beforeEach(() => {
  vi.useFakeTimers();
  mocks.replace.mockClear();
  mocks.params = new URLSearchParams('branch=b1&page=4&expiredPage=2&heldPage=3');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const mount = (search = '', locationId = '') =>
  render(
    <LotSearch
      inputClassName="select"
      locationId={locationId}
      locations={[
        { id: 'loc-1', name: 'Rack' },
        { id: 'loc-2', name: 'Fridge' },
      ]}
      search={search}
    />
  );

describe('LotSearch', () => {
  it('waits for typing to stop, then searches and returns every list to page 1', async () => {
    mount();
    const box = screen.getByLabelText('Search lots');
    fireEvent.change(box, { target: { value: 'para' } });
    fireEvent.change(box, { target: { value: 'paracetamol' } });
    await act(() => vi.advanceTimersByTimeAsync(LOT_SEARCH_DEBOUNCE_MS - 1));
    expect(mocks.replace).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(
      '/pharmacy/inventory?branch=b1&q=paracetamol'
    );
  });

  it('clears the search from the URL', async () => {
    mocks.params = new URLSearchParams('branch=b1&q=para&page=2');
    mount('para');
    fireEvent.change(screen.getByLabelText('Search lots'), { target: { value: '' } });
    await act(() => vi.advanceTimersByTimeAsync(LOT_SEARCH_DEBOUNCE_MS));
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/pharmacy/inventory?branch=b1');
  });

  it('filters by location at once and returns to page 1', () => {
    mount('', '');
    fireEvent.change(document.querySelector('select[name="loc"]')!, { target: { value: 'loc-2' } });
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(
      '/pharmacy/inventory?branch=b1&loc=loc-2'
    );
  });

  it('searches on Enter without waiting', () => {
    mount();
    fireEvent.change(screen.getByLabelText('Search lots'), { target: { value: 'B-17' } });
    fireEvent.submit(screen.getByRole('search'));
    expect(mocks.replace).toHaveBeenCalledWith('/pharmacy/inventory?branch=b1&q=B-17');
  });

  it('does nothing for a term that is already applied', async () => {
    mount('para');
    await act(() => vi.advanceTimersByTimeAsync(LOT_SEARCH_DEBOUNCE_MS * 2));
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it('builds a newer change over an older navigation the URL has not shown yet', async () => {
    mount();
    fireEvent.change(screen.getByLabelText('Search lots'), { target: { value: 'para' } });
    await act(() => vi.advanceTimersByTimeAsync(LOT_SEARCH_DEBOUNCE_MS));
    expect(mocks.replace).toHaveBeenLastCalledWith('/pharmacy/inventory?branch=b1&q=para');
    // The search is still on its way (the URL params above are unchanged): the location filter
    // must carry it, not rebuild from the old URL and wipe it.
    fireEvent.change(document.querySelector('select[name="loc"]')!, { target: { value: 'loc-2' } });
    expect(mocks.replace).toHaveBeenLastCalledWith(
      '/pharmacy/inventory?branch=b1&q=para&loc=loc-2'
    );
  });
});
