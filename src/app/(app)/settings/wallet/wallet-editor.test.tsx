import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { WalletEditor } from './wallet-editor';

it('previews edits before saving, displays TEST and prints only the selected branch poster', async () => {
  const save = vi.fn().mockResolvedValue(undefined),
    poster = vi.fn().mockResolvedValue('/wallet/join/test');
  render(
    <WalletEditor
      design={{
        programDisplayName: 'Example',
        backgroundColor: '#ffffff',
        foregroundColor: '#111110',
        enabled: true,
        logo: null,
      }}
      mode="TEST"
      branches={[{ id: 'branch-a', name: 'North counter' }]}
      onSave={save}
      onPoster={poster}
    />
  );
  fireEvent.change(screen.getByLabelText('Programme name'), { target: { value: 'North rewards' } });
  expect(screen.getByRole('region', { name: 'Card preview' })).toHaveTextContent('North rewards');
  expect(screen.getByText(/unsigned/i)).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Card preview' })).toHaveTextContent(
    'Powered by DevFathom'
  );
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save design' }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ programDisplayName: 'North rewards' })
    )
  );
  fireEvent.click(screen.getByRole('button', { name: /North counter/ }));
  await waitFor(() => expect(poster).toHaveBeenCalledWith('branch-a'));
  expect(
    await screen.findByRole('img', { name: 'North counter enrollment QR' })
  ).toBeInTheDocument();
});

it('keeps the programme switch labelled and operable with Space, with room for long poster names', async () => {
  const name = 'NorthMarket'.repeat(7);
  const save = vi.fn().mockResolvedValue(undefined);
  const editor = (
    <WalletEditor
      design={{
        programDisplayName: 'North Market',
        backgroundColor: '#ffffff',
        foregroundColor: '#111110',
        enabled: false,
        logo: null,
      }}
      mode="TEST"
      branches={[{ id: 'branch-a', name }]}
      onSave={save}
      onPoster={async () => '/wallet/join/example'}
    />
  );
  // Base UI derives a fallback label after mounting. The initial HTML needs one too.
  const initial = new DOMParser().parseFromString(renderToStaticMarkup(editor), 'text/html');
  const labelId = initial.querySelector('[role="checkbox"]')?.getAttribute('aria-labelledby');
  expect(initial.getElementById(labelId ?? '')?.textContent).toBe('Enable card programme');
  render(editor);
  expect(screen.getByLabelText('Programme name')).toHaveClass('h-11');
  expect(screen.getByLabelText(/Logo \(PNG/)).toHaveClass('h-11');
  const toggle = screen.getByRole('checkbox', { name: 'Enable card programme' });
  expect(toggle).not.toBeChecked();
  toggle.focus();
  const space = { key: ' ', code: 'Space' };
  fireEvent.keyDown(toggle, space);
  fireEvent.keyUp(toggle, space);
  expect(toggle).toBeChecked();
  expect(screen.queryByRole('button', { name: name + ' poster' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save design' }));
  const branch = await screen.findByRole('button', { name: name + ' poster' });
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
  expect(branch).toHaveClass('max-w-full', 'min-h-11', 'whitespace-normal', 'wrap-anywhere');
  fireEvent.click(branch);
  expect(await screen.findByText('Scan to join at ' + name)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Print poster' })).toHaveClass('h-11');
});
