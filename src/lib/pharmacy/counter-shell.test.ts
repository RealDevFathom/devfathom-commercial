import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  armCounterShell,
  clearCounterShell,
  counterShellAssets,
  COUNTER_SHELL_CACHES,
} from './counter-shell';

const counterScope = 'https://test-counter.invalid/pharmacy/counter';

// Model only the reply port the page passes to its worker. No registrations or network requests.
class TestChannel {
  port1: { onmessage?: (event: { data: unknown }) => void } = {};
  port2 = { reply: (data: unknown) => this.port1.onmessage?.({ data }) };
}

function worker() {
  const pending = Object.assign(new EventTarget(), {
    state: 'installing',
    postMessage: vi.fn<(message: unknown, ports: [TestChannel['port2']]) => void>(),
  });
  return pending;
}

function registration(scope = counterScope) {
  return { scope, active: worker(), unregister: vi.fn().mockResolvedValue(true) };
}

function assetDocument() {
  const doc = document.implementation.createHTMLDocument('Synthetic counter');
  const base = doc.createElement('base');
  base.href = counterScope;
  doc.head.append(base);
  return doc;
}

function setupBrowser() {
  const register = vi.fn();
  const getRegistrations = vi.fn().mockResolvedValue([]);
  const deleteCache = vi.fn().mockResolvedValue(true);
  const doc = assetDocument();
  vi.stubGlobal('navigator', { serviceWorker: { register, getRegistrations } });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('caches', { delete: deleteCache });
  vi.stubGlobal('MessageChannel', TestChannel);
  vi.stubGlobal('performance', {});
  return { register, getRegistrations, deleteCache, doc };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('counter shell assets', () => {
  it('returns sorted unique same-origin Next static paths, without query or fragment', () => {
    const doc = assetDocument();
    doc.body.innerHTML = `
      <script src="/_next/static/z.js?build=test"></script><script src=""></script>
      <script src="/_next/staticish/unrelated.js"></script>
      <link href="https://test-counter.invalid/_next/static/a.css#test">
      <link href="https://different.invalid/_next/static/foreign.css">
      <link href="http://["><link href="/_next/static">
    `;
    const getEntriesByType = vi
      .fn()
      .mockReturnValue([
        { name: '/_next/static/z.js#repeat' },
        { name: '/_next/static/m.woff2' },
        { name: '/pharmacy/counter' },
      ]);
    vi.stubGlobal('performance', { getEntriesByType });
    expect(counterShellAssets(doc)).toEqual([
      '/_next/static/a.css',
      '/_next/static/m.woff2',
      '/_next/static/z.js',
    ]);
    expect(getEntriesByType).toHaveBeenCalledExactlyOnceWith('resource');
  });

  it('returns no paths with an empty document and no performance API', () => {
    const doc = assetDocument();
    vi.stubGlobal('performance', undefined);
    expect(counterShellAssets(doc)).toEqual([]);
  });
});

describe('armCounterShell', () => {
  it('registers only the counter scope and sends the current build paths to its active worker', async () => {
    const { doc, register } = setupBrowser();
    doc.body.innerHTML = '<script src="/_next/static/test.js?build=test"></script>';
    const active = worker();
    active.postMessage.mockImplementation((_message, [port]) => port.reply({ ok: true }));
    register.mockResolvedValue({ active });
    await expect(armCounterShell()).resolves.toBe(true);
    expect(register).toHaveBeenCalledExactlyOnceWith('/pharmacy-counter-sw.js', {
      scope: '/pharmacy/counter',
    });
    expect(active.postMessage).toHaveBeenCalledExactlyOnceWith(
      { type: 'arm', assets: ['/_next/static/test.js'] },
      [expect.any(Object)]
    );
  });

  it.each(['installing', 'waiting'])('waits for a %s worker to activate', async (slot) => {
    const { register } = setupBrowser();
    const pending = worker();
    pending.postMessage.mockImplementation((_message, [port]) => port.reply({ ok: true }));
    register.mockResolvedValue({ active: null, [slot]: pending });
    const armed = armCounterShell();
    await Promise.resolve();
    pending.state = 'installed';
    pending.dispatchEvent(new Event('statechange'));
    expect(pending.postMessage).not.toHaveBeenCalled();
    pending.state = 'activated';
    pending.dispatchEvent(new Event('statechange'));
    await expect(armed).resolves.toBe(true);
  });

  it.each([undefined, {}])(
    'returns false when service workers are unavailable (%j)',
    async (navigatorValue) => {
      vi.stubGlobal('navigator', navigatorValue);
      await expect(armCounterShell()).resolves.toBe(false);
    }
  );

  it('returns false when registration fails or returns no worker', async () => {
    const { register } = setupBrowser();
    register
      .mockRejectedValueOnce(new Error('Synthetic registration unavailable'))
      .mockResolvedValueOnce({});
    await expect(armCounterShell()).resolves.toBe(false);
    await expect(armCounterShell()).resolves.toBe(false);
  });

  it.each([null, {}, { ok: false }, { ok: 'true' }])(
    'requires an explicit positive acknowledgement (%j)',
    async (answer) => {
      const { register } = setupBrowser();
      const active = worker();
      active.postMessage.mockImplementation((_message, [port]) => port.reply(answer));
      register.mockResolvedValue({ active });
      await expect(armCounterShell()).resolves.toBe(false);
    }
  );

  it.each(['activation', 'reply'])(
    'returns false at the 30-second %s deadline, not before',
    async (phase) => {
      const { register } = setupBrowser();
      vi.useFakeTimers();
      const candidate = worker();
      register.mockResolvedValue(
        phase === 'activation' ? { installing: candidate } : { active: candidate }
      );
      const complete = vi.fn();
      const armed = armCounterShell().then(complete);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(complete).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await armed;
      expect(complete).toHaveBeenCalledExactlyOnceWith(false);
      expect(candidate.postMessage).toHaveBeenCalledTimes(phase === 'activation' ? 0 : 1);
    }
  );
});

describe('clearCounterShell', () => {
  it('waits for the active counter worker before deleting only its shell caches and unregistering', async () => {
    const { getRegistrations, deleteCache } = setupBrowser();
    const counter = registration();
    const idle = { ...registration(), active: null };
    const unrelated = registration(`${counterScope}/other`);
    getRegistrations.mockResolvedValue([counter, idle, unrelated]);
    const cleared = clearCounterShell();
    await Promise.resolve();
    expect(counter.active.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'clear' }, [
      expect.any(Object),
    ]);
    expect(deleteCache).not.toHaveBeenCalled();
    expect(counter.unregister).not.toHaveBeenCalled();
    counter.active.postMessage.mock.calls[0]![1][0].reply({ ok: true });
    await cleared;
    expect(deleteCache.mock.calls).toEqual(COUNTER_SHELL_CACHES.map((name) => [name]));
    expect(counter.unregister).toHaveBeenCalledTimes(1);
    expect(idle.unregister).toHaveBeenCalledTimes(1);
    expect(deleteCache.mock.invocationCallOrder[1]).toBeLessThan(
      counter.unregister.mock.invocationCallOrder[0]!
    );
    expect(unrelated.active.postMessage).not.toHaveBeenCalled();
    expect(unrelated.unregister).not.toHaveBeenCalled();
  });

  it('continues cleanup after five seconds if the worker never responds', async () => {
    const { getRegistrations, deleteCache } = setupBrowser();
    const counter = registration();
    getRegistrations.mockResolvedValue([counter]);
    vi.useFakeTimers();
    const cleared = clearCounterShell();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(deleteCache).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await cleared;
    expect(deleteCache).toHaveBeenCalledTimes(2);
    expect(counter.unregister).toHaveBeenCalledTimes(1);
  });

  it('deletes caches if workers are unavailable and handles absence of browser APIs', async () => {
    const { deleteCache } = setupBrowser();
    vi.stubGlobal('navigator', undefined);
    await expect(clearCounterShell()).resolves.toBeUndefined();
    expect(deleteCache.mock.calls).toEqual(COUNTER_SHELL_CACHES.map((name) => [name]));
    vi.stubGlobal('caches', undefined);
    await expect(clearCounterShell()).resolves.toBeUndefined();
  });

  it('attempts unregistering even if enumeration or cache deletion failed earlier', async () => {
    const { getRegistrations, deleteCache } = setupBrowser();
    const counter = registration();
    getRegistrations
      .mockRejectedValueOnce(new Error('Synthetic enumeration failure'))
      .mockResolvedValueOnce([counter]);
    deleteCache.mockRejectedValueOnce(new Error('Synthetic storage unavailable'));
    counter.unregister.mockRejectedValueOnce(new Error('Synthetic unregister failure'));
    await expect(clearCounterShell()).resolves.toBeUndefined();
    expect(deleteCache).toHaveBeenCalledTimes(2);
    expect(counter.unregister).toHaveBeenCalledTimes(1);
  });
});
