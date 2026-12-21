import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectTestMachine, type SetupPort } from './connection';
import { FakeMachine } from './fake-machine';
import { newTestReference, READY, receiptFrame, testFrame } from './protocol';

const ref = 'test-abcdefghijklmnopabcdefghijklmnop';
const bytes = (frame: string) => new TextEncoder().encode(frame);
const lifetime = () => new AbortController().signal;

function serialFixture() {
  let input!: ReadableStreamDefaultController<Uint8Array>;
  const sent = vi.fn<(frame: Uint8Array) => void>();
  const port = Object.assign(new EventTarget(), {
    open: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        input = controller;
      },
    }),
    writable: new WritableStream<Uint8Array>({ write: sent }),
  }) satisfies SetupPort;
  return { port, input, sent };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('local fake-machine link', () => {
  it('opens at the simulator baud rate, accepts split frames, and releases both stream locks', async () => {
    const { port, input, sent } = serialFixture();
    input.enqueue(bytes(READY.slice(0, 3)));
    input.enqueue(bytes(READY.slice(3)));
    const connection = await connectTestMachine(port, lifetime());
    expect(port.open).toHaveBeenCalledWith({ baudRate: 9600 });
    expect(sent).not.toHaveBeenCalled();
    const reply = receiptFrame(ref, 1250);
    sent.mockImplementation(() => {
      input.enqueue(bytes(reply.slice(0, 17)));
      input.enqueue(bytes(reply.slice(17)));
    });
    expect(await connection.sendTestAmount(ref, 1250)).toBe('RECEIVED');
    expect(new TextDecoder().decode(sent.mock.calls[0][0])).toBe(testFrame(ref, 1250));
    await connection.disconnect();
    expect(port.readable.locked).toBe(false);
    expect(port.writable.locked).toBe(false);
    expect(port.close).toHaveBeenCalledTimes(1);
  });

  it('writes nothing to a device without the simulator greeting', async () => {
    const { port, input, sent } = serialFixture();
    input.enqueue(bytes('OTHER\n'));
    await expect(connectTestMachine(port, lifetime())).rejects.toThrow('Fake machine unavailable');
    expect(sent).not.toHaveBeenCalled();
  });

  it('rejects a late simulator greeting even when the timeout callback is delayed', async () => {
    const { port, input, sent } = serialFixture();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const pending = connectTestMachine(port, lifetime());
    await vi.waitFor(() => expect(port.readable.locked).toBe(true));
    clock.mockReturnValue(5_001);
    input.enqueue(bytes(READY));
    await expect(pending).rejects.toThrow('Fake machine unavailable');
    expect(sent).not.toHaveBeenCalled();
  });

  it('caches one dispatch for concurrent duplicates and keeps a lost reply UNKNOWN', async () => {
    const { port, input, sent } = serialFixture();
    input.enqueue(bytes(READY));
    const connection = await connectTestMachine(port, lifetime());
    const pending = [connection.sendTestAmount(ref, 100), connection.sendTestAmount(ref, 100)];
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    port.dispatchEvent(new Event('disconnect'));
    expect(await Promise.all(pending)).toEqual(['UNKNOWN', 'UNKNOWN']);
    expect(await connection.sendTestAmount(ref, 100)).toBe('UNKNOWN');
    expect(sent).toHaveBeenCalledTimes(1);
    await connection.disconnect();
  });

  it('the fake honours the original amount for an operationRef even on a fresh port', async () => {
    const fake = new FakeMachine();
    async function send(amount: number) {
      const connection = await connectTestMachine(fake.port(), lifetime());
      const outcome = await connection.sendTestAmount(ref, amount);
      await connection.disconnect();
      return outcome;
    }
    expect(await send(100)).toBe('RECEIVED');
    expect(await send(100)).toBe('RECEIVED');
    expect(await send(200)).toBe('UNKNOWN');
    expect(await send(100)).toBe('RECEIVED');
    expect(fake.testCount).toBe(1);
  });

  it('replays a lost simulated receipt on reconnect without another test charge', async () => {
    const fake = new FakeMachine();
    const device = fake.port();
    const cable = serialFixture();
    await device.open({ baudRate: 9600 });
    const writer = device.writable!.getWriter();
    cable.input.enqueue(bytes(READY));
    cable.sent.mockImplementation(async (frame) => {
      // The device acted, but its reply never made it back to the computer.
      await writer.write(frame);
      cable.port.dispatchEvent(new Event('disconnect'));
    });
    const first = await connectTestMachine(cable.port, lifetime());
    expect(await first.sendTestAmount(ref, 100)).toBe('UNKNOWN');
    expect(fake.testCount).toBe(1);
    await first.disconnect();
    writer.releaseLock();
    await device.close();

    const second = await connectTestMachine(fake.port(), lifetime());
    expect(await second.sendTestAmount(ref, 100)).toBe('RECEIVED');
    expect(fake.testCount).toBe(1);
    await second.disconnect();
  });

  it('refuses unexpected card fields before entering anything in the fake ledger', async () => {
    const fake = new FakeMachine();
    const port = fake.port();
    await port.open({ baudRate: 9600 });
    const writer = port.writable!.getWriter();
    const unexpected = testFrame(ref, 100).trimEnd() + ' cvv=000\n';
    await expect(writer.write(bytes(unexpected))).rejects.toThrow('Invalid test frame');
    expect(fake.testCount).toBe(0);
    writer.releaseLock();
    await port.close();
  });

  it('closes a silent connection on timeout and reports UNKNOWN', async () => {
    vi.useFakeTimers();
    const { port, input } = serialFixture();
    input.enqueue(bytes(READY));
    const connection = await connectTestMachine(port, lifetime());
    const pending = connection.sendTestAmount(ref, 100);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBe('UNKNOWN');
    expect(connection.disconnected.aborted).toBe(true);
    await connection.disconnect();
  });

  it.each([
    [4_999, 'RECEIVED'],
    [5_000, 'UNKNOWN'],
    [5_001, 'UNKNOWN'],
  ] as const)(
    'handles a receipt after %i ms before the timeout callback runs',
    async (elapsed, expected) => {
      const { port, input, sent } = serialFixture();
      input.enqueue(bytes(READY));
      const connection = await connectTestMachine(port, lifetime());
      const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000);
      sent.mockImplementation(() => {
        // A busy browser can deliver the matching reply before running an overdue timer.
        clock.mockReturnValue(1_000 + elapsed);
        input.enqueue(bytes(receiptFrame(ref, 100)));
      });
      expect(await connection.sendTestAmount(ref, 100)).toBe(expected);
      expect(connection.disconnected.aborted).toBe(expected === 'UNKNOWN');
      expect(await connection.sendTestAmount(ref, 100)).toBe(expected);
      expect(sent).toHaveBeenCalledTimes(1);
      await connection.disconnect();
    }
  );

  it('keeps unsolicited synthetic card fields out of results, storage, logs and outgoing frames', async () => {
    const logs = (['debug', 'info', 'log', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {})
    );
    const store = vi.spyOn(Storage.prototype, 'setItem');
    const { port, input, sent } = serialFixture();
    input.enqueue(bytes(READY));
    const connection = await connectTestMachine(port, lifetime());
    const synthetic = 'pan=0000000000000000;cvv=000';
    expect(await connection.sendTestAmount(synthetic, 100)).toBe('UNKNOWN');
    expect(sent).not.toHaveBeenCalled();
    sent.mockImplementation(() => input.enqueue(bytes(synthetic)));
    const result = await connection.sendTestAmount(ref, 100);
    expect(result).toBe('UNKNOWN');
    expect(new TextDecoder().decode(sent.mock.calls[0][0])).toBe(testFrame(ref, 100));
    expect(store).not.toHaveBeenCalled();
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    await connection.disconnect();
  });

  it('generates a different alphabetic operationRef for each new test', () => {
    const first = newTestReference();
    expect(first).toMatch(/^test-[a-p]{32}$/);
    expect(newTestReference()).not.toBe(first);
  });
});
