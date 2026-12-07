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
  const timers = new Set<() => void>();
  __setRouterDependenciesForTests({
    now: () => clock.now,
    storedSettings,
    settingsTimer: (_ms: number, onTimeout: () => void) => {
      timers.add(onTimeout);
      return () => timers.delete(onTimeout);
    },
  } as Partial<RouterDependencies>);
  return {
    storedSettings,
    timers,
    fireTimers: () => [...timers].forEach((fire) => fire()),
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

describe('a stuck policy read is bounded', () => {
  const never = () => new Promise<StoredAISettings | null>(() => undefined);

  it('no previous policy: all 20 callers fail closed once the limit passes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = setup(never);
    const calls = settle(many());
    await Promise.resolve();
    h.fireTimers();
    for (const r of await calls) {
      expect(r).toMatchObject({
        status: 'rejected',
        reason: { name: 'AIUnavailableError', reason: 'SETTINGS_UNAVAILABLE' },
      });
    }
    expect(h.storedSettings).toHaveBeenCalledTimes(1);
  });

  it('a previous policy inside five minutes is served to all callers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let stuck = false;
    const h = setup(() => (stuck ? never() : Promise.resolve(stored('ForceBedrock'))));
    await expect(readForcedProvider({})).resolves.toBe('bedrock');
    stuck = true;
    h.advance(31_000);
    const calls = Promise.all(many());
    await Promise.resolve();
    h.fireTimers();
    await expect(calls).resolves.toEqual(Array(20).fill('bedrock'));
  });

  it('a previous policy older than five minutes fails closed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let stuck = false;
    const h = setup(() => (stuck ? never() : Promise.resolve(stored('ForceBedrock'))));
    await expect(readForcedProvider({})).resolves.toBe('bedrock');
    stuck = true;
    h.advance(5 * 60_000 + 1_000);
    const calls = settle(many());
    await Promise.resolve();
    h.fireTimers();
    for (const r of await calls) {
      expect(r).toMatchObject({ status: 'rejected', reason: { reason: 'SETTINGS_UNAVAILABLE' } });
    }
  });

  it('after the failure window a new read is attempted and its success is used', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let stuck = true;
    const h = setup(() => (stuck ? never() : Promise.resolve(stored('ForceBedrock'))));
    const first = settle(many(3));
    await Promise.resolve();
    h.fireTimers();
    await first;
    expect(h.storedSettings).toHaveBeenCalledTimes(1);
    h.advance(1_000);
    await expect(readForcedProvider({})).rejects.toMatchObject({ reason: 'SETTINGS_UNAVAILABLE' });
    expect(h.storedSettings).toHaveBeenCalledTimes(1);
    stuck = false;
    h.advance(5_001);
    await expect(readForcedProvider({})).resolves.toBe('bedrock');
    expect(h.storedSettings).toHaveBeenCalledTimes(2);
  });

  it('the abandoned read resolving late changes nothing and throws nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const lateResolvers: Array<(v: StoredAISettings | null) => void> = [];
    const h = setup(
      () => new Promise<StoredAISettings | null>((resolve) => lateResolvers.push(resolve))
    );
    const first = settle(many(2));
    await Promise.resolve();
    h.fireTimers();
    await first;
    lateResolvers[0](stored('ForceBedrock'));
    await Promise.resolve();
    await Promise.resolve();
    h.advance(1_000);
    // Still unknown: the late result must not have populated the cache.
    await expect(readForcedProvider({})).rejects.toMatchObject({ reason: 'SETTINGS_UNAVAILABLE' });
    expect(h.storedSettings).toHaveBeenCalledTimes(1);
  });

  it('the abandoned read rejecting late causes no unhandled rejection', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const lateRejectors: Array<(e: unknown) => void> = [];
      const h = setup(
        () => new Promise<StoredAISettings | null>((_, reject) => lateRejectors.push(reject))
      );
      const first = settle(many(2));
      await Promise.resolve();
      h.fireTimers();
      await first;
      lateRejectors[0](new Error('db finally failed'));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('the failure window starts when the read times out, not when it began', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = setup(never);
    const first = settle(many(3));
    await Promise.resolve();
    h.advance(5_000);
    h.fireTimers();
    await first;
    expect(h.storedSettings).toHaveBeenCalledTimes(1);
    h.advance(10);
    const second = await settle(many(3));
    expect(h.storedSettings).toHaveBeenCalledTimes(1);
    for (const r of second) {
      expect(r).toMatchObject({ status: 'rejected', reason: { reason: 'SETTINGS_UNAVAILABLE' } });
    }
    h.advance(3_000);
    const third = settle([readForcedProvider({})]);
    await Promise.resolve();
    expect(h.storedSettings).toHaveBeenCalledTimes(2);
    h.fireTimers();
    await third;
  });

  it('after a timeout, last-known is served at once without a new read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let stuck = false;
    const h = setup(() => (stuck ? never() : Promise.resolve(stored('ForceBedrock'))));
    await expect(readForcedProvider({})).resolves.toBe('bedrock');
    stuck = true;
    h.advance(31_000);
    const first = Promise.all(many(2));
    await Promise.resolve();
    h.advance(5_000);
    h.fireTimers();
    await expect(first).resolves.toEqual(['bedrock', 'bedrock']);
    h.advance(10);
    await expect(readForcedProvider({})).resolves.toBe('bedrock');
    expect(h.storedSettings).toHaveBeenCalledTimes(2);
  });

  it('a last-known policy read 4m58s before the read began is refused once the timeout fires', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let stuck = false;
    const h = setup(() => (stuck ? never() : Promise.resolve(stored('ForceBedrock'))));
    await expect(readForcedProvider({})).resolves.toBe('bedrock');
    stuck = true;
    h.advance(4 * 60_000 + 58_000);
    const calls = settle(many(3));
    await Promise.resolve();
    h.advance(5_000);
    h.fireTimers();
    for (const r of await calls) {
      expect(r).toMatchObject({ status: 'rejected', reason: { reason: 'SETTINGS_UNAVAILABLE' } });
    }
  });

  it('a late success of an abandoned read after a newer successful read does not change the cache', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const resolvers: Array<(v: StoredAISettings | null) => void> = [];
    let calls = 0;
    const h = setup(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<StoredAISettings | null>((resolve) => resolvers.push(resolve));
      }
      return Promise.resolve(stored('ForceBedrock'));
    });
    const first = settle([readForcedProvider({})]);
    await Promise.resolve();
    h.advance(5_000);
    h.fireTimers();
    await first;
    h.advance(3_001);
    await expect(readForcedProvider({})).resolves.toBe('bedrock');
    resolvers[0](stored('Auto'));
    await Promise.resolve();
    await Promise.resolve();
    await expect(readForcedProvider({})).resolves.toBe('bedrock');
    expect(h.storedSettings).toHaveBeenCalledTimes(2);
  });

  it('a read that settles in time leaves no pending timer', async () => {
    const h = setup(async () => stored('Auto'));
    await expect(readForcedProvider({})).resolves.toBeNull();
    expect(h.timers.size).toBe(0);
    const failing = setup(async () => {
      throw new Error('db down');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await settle([readForcedProvider({})]);
    expect(failing.timers.size).toBe(0);
  });
});
