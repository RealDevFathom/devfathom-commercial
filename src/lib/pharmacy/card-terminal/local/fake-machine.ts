import type { SetupPort } from './connection';
import { READY, receiptFrame, validTest } from './protocol';

/** In-memory fake device. Reopening its port preserves the original simulated operations. */
export class FakeMachine {
  private readonly received = new Map<string, number>();

  get testCount() {
    return this.received.size;
  }

  port(): SetupPort {
    return new FakePort((bytes) => {
      if (bytes.length > 100) throw new Error('Invalid test frame');
      const match = /^DF-FAKE\/1 TEST (test-[a-p]{32}) PKR ([1-9][0-9]{0,7})\n$/.exec(
        new TextDecoder().decode(bytes)
      );
      if (!match) throw new Error('Invalid test frame');
      const [, ref, minor] = match;
      const amount = Number(minor);
      if (!validTest(ref, amount)) throw new Error('Invalid test amount');

      const original = this.received.get(ref);
      if (original !== undefined && original !== amount) throw new Error('Operation conflict');
      if (original === undefined) this.received.set(ref, amount);
      return receiptFrame(ref, amount);
    });
  }
}

class FakePort extends EventTarget implements SetupPort {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;

  constructor(private readonly receive: (bytes: Uint8Array) => string) {
    super();
  }

  async open() {
    const encoder = new TextEncoder();
    let output: ReadableStreamDefaultController<Uint8Array>;
    this.readable = new ReadableStream({
      start(controller) {
        output = controller;
        output.enqueue(encoder.encode(READY));
      },
    });
    this.writable = new WritableStream({
      write: (bytes) => output.enqueue(encoder.encode(this.receive(bytes))),
    });
  }

  async close() {
    this.readable = null;
    this.writable = null;
  }
}
