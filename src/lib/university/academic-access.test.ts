import { afterEach, expect, it, vi } from 'vitest';
import { queueAcademicAccess } from './academic-access';

afterEach(() => {
  vi.useRealTimers();
});

it('shares unsent checks by host only and observes revocation during an earlier request', async () => {
  vi.useFakeTimers();
  let enabled = true;
  const lookup = vi.fn(async (host: string) => {
    const snapshot = { host, enabled };
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    return snapshot;
  });
  const read = queueAcademicAccess(lookup);
  const a = read('a.localhost');
  expect(read('a.localhost')).toBe(a);
  const b = read('b.localhost');
  expect(b).not.toBe(a);
  await vi.advanceTimersByTimeAsync(80);
  enabled = false;
  const revoked = read('a.localhost');
  expect(revoked).not.toBe(a);
  await vi.runAllTimersAsync();
  expect(await a).toEqual({ host: 'a.localhost', enabled: true });
  expect(await b).toEqual({ host: 'b.localhost', enabled: true });
  expect(await revoked).toEqual({ host: 'a.localhost', enabled: false });
  expect(lookup).toHaveBeenCalledTimes(3);
});

it('drops failed checks before retrying', async () => {
  vi.useFakeTimers();
  const lookup = vi
    .fn()
    .mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValueOnce(true);
  const read = queueAcademicAccess(lookup);
  const failure = expect(read('university')).rejects.toThrow('Unavailable');
  await vi.runAllTimersAsync();
  await failure;
  const retry = read('university');
  await vi.runAllTimersAsync();
  expect(await retry).toBe(true);
});
