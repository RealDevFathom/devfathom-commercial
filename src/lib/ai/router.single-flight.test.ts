import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  __setRouterDependenciesForTests,
  readForcedProvider,
  type RouterDependencies,
} from './router';
import type { StoredAISettings } from './spend';

const stored = (mode: StoredAISettings['mode']): StoredAISettings => ({
  mode,
  providerOrder: [],
  fallbackEnabled: true,
  capsUsd: {},
  models: { anthropic: {}, openai: {}, bedrock: {} },
  updatedAt: new Date('2026-11-01T00:00:00Z'),
  updatedBy: 'operator-1',
});

function setup(read: () => Promise<StoredAISettings | null>) {
  const clock = { now: new Date('2026-11-02T12:00:00Z') };
  const storedSettings = vi.fn(read);
  __setRouterDependenciesForTests({
    now: () => clock.now,
    storedSettings,
  } as Partial<RouterDependencies>);
  return {
    storedSettings,
    advance: (ms: number) => {
      clock.now = new Date(clock.now.getTime() + ms);
    },
  };
}

const many = (n = 20) => Array.from({ length: n }, () => readForcedProvider({}));
const settle = (promises: Promise<unknown>[]) => Promise.allSettled(promises);

afterEach(() => {
  __setRouterDependenciesForTests(null);
  vi.restoreAllMocks();
});

describe('the platform AI policy is read one request at a time', () => {
  it('20 concurrent callers on an expired cache issue exactly one read', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = setup(async () => {
      await gate;
      return stored('ForceBedrock');
    });
    const calls = many();
    release();
    await expect(Promise.all(calls)).resolves.toEqual(Array(20).fill('bedrock'));
    expect(h.storedSettings).toHaveBeenCalledTimes(1);
  });

  it('a failing read with no previous policy: callers in the interval all fail closed, no extra reads', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = setup(async () => {
      throw new Error('db down');
    });
    const first = await settle(many());
    expect(h.storedSettings).toHaveBeenCalledTimes(1);
    h.advance(1_000);
    const second = await settle(many());
    expect(h.storedSettings).toHaveBeenCalledTimes(1);
    for (const r of [...first, ...second]) {
      expect(r).toMatchObject({
        status: 'rejected',
        reason: { name: 'AIUnavailableError', reason: 'SETTINGS_UNAVAILABLE' },
      });
    }
  });

  it('a failing read within the stale limit: all callers get the last known policy, no extra reads', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let fail = false;
    const h = setup(async () => {
      if (fail) throw new Error('db down');
      return stored('ForceBedrock');
    });
    await expect(readForcedProvider({})).resolves.toBe('bedrock');
    fail = true;
    h.advance(31_000);
    await expect(Promise.all(many())).resolves.toEqual(Array(20).fill('bedrock'));
    expect(h.storedSettings).toHaveBeenCalledTimes(2);
    h.advance(1_000);
    await expect(Promise.all(many())).resolves.toEqual(Array(20).fill('bedrock'));
    expect(h.storedSettings).toHaveBeenCalledTimes(2);
  });

  it('reads again once the failure interval has passed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = setup(async () => {
      throw new Error('db down');
    });
    await settle(many());
    h.advance(5_001);
    await settle(many());
    expect(h.storedSettings).toHaveBeenCalledTimes(2);
  });

  it('a rejected read leaves no stuck in-flight promise, and a success clears the failure at once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let fail = true;
    const h = setup(async () => {
      if (fail) throw new Error('db down');
      return stored('Auto');
    });
    await expect(readForcedProvider({})).rejects.toMatchObject({ reason: 'SETTINGS_UNAVAILABLE' });
    fail = false;
    h.advance(5_001);
    await expect(readForcedProvider({})).resolves.toBeNull();
    expect(h.storedSettings).toHaveBeenCalledTimes(2);
    // Served from the fresh cache; the earlier failure no longer applies.
    await expect(readForcedProvider({})).resolves.toBeNull();
    expect(h.storedSettings).toHaveBeenCalledTimes(2);
  });

  it('the last known policy is never kept past five minutes from its real read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let fail = false;
    const h = setup(async () => {
      if (fail) throw new Error('db down');
      return stored('ForceBedrock');
    });
    await expect(readForcedProvider({})).resolves.toBe('bedrock');
    fail = true;
    h.advance(4 * 60_000);
    await expect(readForcedProvider({})).resolves.toBe('bedrock');
    // Callers inside the failure interval still age against the original read time.
    h.advance(1_000);
    await expect(readForcedProvider({})).resolves.toBe('bedrock');
    h.advance(61_000);
    await expect(Promise.all(many(3))).rejects.toMatchObject({ reason: 'SETTINGS_UNAVAILABLE' });
    expect(h.storedSettings.mock.calls.length).toBeLessThanOrEqual(3);
  });
});
