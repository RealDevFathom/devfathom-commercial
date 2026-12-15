import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { usePlaybackBranches, WatchRecording } from './watch-recording';

function Viewer() {
  const branches = usePlaybackBranches('audit');
  return branches.includes('branch') ? <WatchRecording source="audit" id="entry" /> : null;
}
afterEach(() => {
  vi.unstubAllGlobals();
});

it('hides playback without branch access and requests no media', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ branches: ['another'] }));
  vi.stubGlobal('fetch', fetch);
  render(<Viewer />);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('button', { name: 'Watch recording' })).toBeNull();
});

it('requests a single server-determined moment on click and shows a missing recording in place', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ branches: ['branch'] }))
    .mockResolvedValueOnce(
      Response.json({
        at: '2026-06-01T05:04:03Z',
        timeZone: 'Asia/Karachi',
        choices: [{ id: 'cam', name: 'Front counter' }],
        cameraId: 'cam',
        offset: -4,
        message: 'No footage.',
      })
    )
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  render(<Viewer />);
  fireEvent.click(await screen.findByRole('button', { name: 'Watch recording' }));
  expect(await screen.findByText('No footage.')).toBeVisible();
  expect(screen.getByText(/10:04:03.*Asia\/Karachi/)).toBeVisible();
  expect(screen.getByText(/4 seconds behind/)).toBeVisible();
  expect(fetch.mock.calls[1][0]).toBe('/api/cameras/playback');
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ source: 'audit', id: 'entry' });
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(/do not have access/)).toBeVisible();
  expect(screen.queryByText('Front counter')).toBeNull();
});
