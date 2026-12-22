import { READY, receiptFrame, testFrame, validTest } from './protocol';

/** The subset of a Web Serial port used by this computer's setup diagnostic. */
export interface SetupPort extends EventTarget {
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  readonly readable: ReadableStream<Uint8Array> | null;
  readonly writable: WritableStream<Uint8Array> | null;
}

type Outcome = 'RECEIVED' | 'UNKNOWN';
export interface LocalTerminalConnection {
  readonly disconnected: AbortSignal;
  sendTestAmount(operationRef: string, amountMinor: number): Promise<Outcome>;
  disconnect(): Promise<void>;
}

export function browserSerial(): { requestPort(): Promise<SetupPort> } | undefined {
  if (typeof navigator === 'undefined' || !globalThis.isSecureContext) return undefined;
  // iPadOS can identify itself as a touch-capable Mac in desktop browsing mode.
  if (
    /Android|iPad|iPhone/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  )
    return undefined;
  return (navigator as Navigator & { serial?: { requestPort(): Promise<SetupPort> } }).serial;
}

// Compare a bounded, exact reply incrementally. Never decode or retain device-supplied fields.
async function expectFrame(reader: ReadableStreamDefaultReader<Uint8Array>, frame: string) {
  let offset = 0;
  while (offset < frame.length) {
    const { value, done } = await reader.read();
    if (done) throw new Error('Closed');
    for (const byte of value) {
      if (byte !== frame.charCodeAt(offset++)) throw new Error('Unexpected reply');
    }
  }
}

export async function connectTestMachine(
  port: SetupPort,
  lifetime: AbortSignal
): Promise<LocalTerminalConnection> {
  lifetime.throwIfAborted();
  await port.open({ baudRate: 9600 });
  const closed = new AbortController();
  const reader = port.readable?.getReader();
  const writer = port.writable?.getWriter();
  let closing: Promise<void> | undefined;

  function disconnect(): Promise<void> {
    if (closing) return closing;
    closed.abort();
    lifetime.removeEventListener('abort', onDisconnect);
    port.removeEventListener('disconnect', onDisconnect);
    closing = Promise.allSettled([reader?.cancel(), writer?.abort()]).then(async () => {
      reader?.releaseLock();
      writer?.releaseLock();
      // Unplugging may already have closed the underlying OS handle.
      await port.close().catch(() => {});
    });
    return closing;
  }
  function onDisconnect() {
    void disconnect();
  }
  lifetime.addEventListener('abort', onDisconnect);
  port.addEventListener('disconnect', onDisconnect);

  // Resolve uncertainty immediately, even if the disconnected driver stalls during cleanup.
  async function bounded<T>(work: () => Promise<T>): Promise<T> {
    closed.signal.throwIfAborted();
    const timeoutMs = 5_000;
    const deadline = performance.now() + timeoutMs;
    const timer = setTimeout(onDisconnect, timeoutMs);
    let stop!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      stop = () => reject(new Error('Disconnected'));
      closed.signal.addEventListener('abort', stop, { once: true });
    });
    try {
      const result = await Promise.race([interrupted, work()]);
      // A delayed timer can lose the race to an already late frame.
      if (performance.now() >= deadline) throw new Error('Timed out');
      return result;
    } finally {
      clearTimeout(timer);
      closed.signal.removeEventListener('abort', stop);
    }
  }

  try {
    if (!reader || !writer || lifetime.aborted) throw new Error('Unavailable');
    await bounded(() => expectFrame(reader, READY));
  } catch {
    void disconnect();
    throw new Error('Fake machine unavailable');
  }

  const operations = new Map<string, { amount: number; result: Promise<Outcome> }>();
  let busy = false;
  async function exchange(ref: string, amount: number): Promise<Outcome> {
    busy = true;
    try {
      await bounded(async () => {
        await writer!.write(new TextEncoder().encode(testFrame(ref, amount)));
        await expectFrame(reader!, receiptFrame(ref, amount));
      });
      return 'RECEIVED';
    } catch {
      void disconnect();
      return 'UNKNOWN';
    } finally {
      busy = false;
    }
  }

  return {
    disconnected: closed.signal,
    disconnect,
    async sendTestAmount(ref, amount) {
      if (!validTest(ref, amount)) return 'UNKNOWN';
      const previous = operations.get(ref);
      if (previous) return previous.amount === amount ? previous.result : 'UNKNOWN';
      if (busy || closed.signal.aborted) return 'UNKNOWN';
      const result = exchange(ref, amount);
      operations.set(ref, { amount, result });
      return result;
    },
  };
}
