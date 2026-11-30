import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { writeToPrinter } from './print-bridge';

const receiptText = 'TEST RECEIPT\nCOUNTER A\n';
const barcode = '781001';

// ESC @ initializes the receipt. ESC p pulses drawer pin 2.
// GS k 4 prints a NUL-terminated CODE39 symbol.
const jobs = [
  {
    name: 'receipt',
    bytes: Buffer.from('\x1b@' + receiptText, 'ascii'),
    hex: '1b405445535420524543454950540a434f554e54455220410a',
  },
  { name: 'drawer', bytes: Buffer.from([27, 112, 0, 25, 250]), hex: '1b700019fa' },
  {
    name: 'barcode',
    bytes: Buffer.from('\x1dk\x04' + barcode + '\0', 'ascii'),
    hex: '1d6b0437383130303100',
  },
];

for (const job of jobs) {
  test('bridge delivers exact ' + job.name + ' bytes', async () => {
    const server = createServer();
    const received = new Promise<Buffer>((resolve, reject) => {
      server.once('connection', (socket) => {
        const chunks: Buffer[] = [];
        socket.on('data', (chunk: Buffer) => chunks.push(chunk));
        socket.once('error', reject);
        socket.once('end', () => resolve(Buffer.concat(chunks)));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      assert(address && typeof address === 'object');
      const id = 'tcp://127.0.0.1:' + address.port;
      await writeToPrinter(id, job.bytes, [id]);
      const actual = await received;
      assert.equal(actual.toString('hex'), job.hex);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
}
