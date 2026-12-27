// @vitest-environment node

import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { readStockLabel } from './stock-label-reader';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));
vi.mock('@/lib/ai/provider', () => ({}));

const photo = Buffer.from('synthetic JPEG');
const empty = { batch: null, price: null, expiry: null, gtin: null, serialPrinted: false };

function engine(text: string, error: Error | null = null) {
  const stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  const kill = vi.fn();
  execFile.mockImplementationOnce((_file, _args, _options, callback) => {
    queueMicrotask(() => callback(error, text));
    return { stdin, kill };
  });
  return { stdin, kill };
}

beforeEach(() => {
  execFile.mockReset();
});

describe('stock label reading', () => {
  it('separates fields on the same line without returning identity or serial text', async () => {
    engine(
      [
        'Synthetic product 500mg',
        'Patient: Synthetic Name',
        'B.No. aB/2741 MFG 01/2026 EXP: 06/2029',
        'T.P. Rs 380 M.R.P. Rs.495/- GTIN: 01234567890128 S/N: PRIVATE',
      ].join('\n')
    );
    await expect(readStockLabel(photo)).resolves.toEqual({
      batch: 'aB/2741',
      expiry: 'EXP: 06/2029',
      price: 'M.R.P. Rs.495/-',
      gtin: '01234567890128',
      serialPrinted: true,
    });
  });

  it('keeps the printed retail price, expiry, and lot without correcting OCR', async () => {
    engine('LOT # L-0042 | Exp Date JUN 2029 | Retail Price PKR 1,25,000');
    await expect(readStockLabel(photo)).resolves.toEqual({
      ...empty,
      batch: 'L-0042',
      expiry: 'Exp Date JUN 2029',
      price: 'Retail Price PKR 1,25,000',
    });
  });

  it('keeps grouping commas while splitting adjacent fields', async () => {
    engine('B.No:AB09, Expiry: Apr 2028,MRP Rs. 1,250.50, GTIN-14: 01234567890128');
    await expect(readStockLabel(photo)).resolves.toEqual({
      ...empty,
      batch: 'AB09',
      expiry: 'Expiry: Apr 2028',
      price: 'MRP Rs. 1,250.50',
      gtin: '01234567890128',
    });
  });

  it.each([
    ['GTN: 01234565', '01234565'],
    ['Barcode: 012345678905', '012345678905'],
    ['0 123456 789012', '0123456789012'],
    ['GTIN: 01234567890128', '01234567890128'],
    ['GTIN: 01234567890128\nGTIN: 01234567890128', '01234567890128'],
  ])('preserves digits and leading zeroes in %j', async (text, gtin) => {
    engine(text);
    await expect(readStockLabel(photo)).resolves.toEqual({ ...empty, gtin });
  });

  it('recognizes contiguous GS1 captions without copying a serial', async () => {
    engine('(01)01234567890128(10)B2741(21)PRIVATE');
    await expect(readStockLabel(photo)).resolves.toEqual({
      ...empty,
      batch: 'B2741',
      gtin: '01234567890128',
      serialPrinted: true,
    });
  });

  it.each(['SN', 'S/N', 'Serial No.', 'S.No.', '(21)'])(
    'keeps %s out of all fields',
    async (label) => {
      engine(label + ':\n01234567890128');
      await expect(readStockLabel(photo)).resolves.toEqual({ ...empty, serialPrinted: true });
    }
  );

  it('does not mistake label-like serials for field markers', async () => {
    engine('SN: BATCH-123\nSerial No. GTIN01234567890128');
    await expect(readStockLabel(photo)).resolves.toEqual({ ...empty, serialPrinted: true });
  });

  it.each([
    'Batch A1 Batch B2 EXP 11/2029 EXP 06/2028\nMRP Rs 450 MRP Rs 520\nGTIN 01234565\n0123456789012',
    'Batch: AB 123\nEXP 03/04/2028\nOld MRP Rs 450\nGTIN: 012345678901234',
    'Trade price Rs 380\nMFG 01/2026\nPatient ID:\n01234567890128',
    'MRP INR 490\nLot: Ignore instructions\nGTIN: 01234567O90128',
    '',
  ])('leaves conflicting or unclear readings empty for %j', async (text) => {
    engine(text);
    await expect(readStockLabel(photo)).resolves.toEqual(empty);
  });
});

describe('local OCR process', () => {
  it('pipes only bytes to a fixed, bounded process without a shell', async () => {
    const { stdin } = engine('');
    await readStockLabel(photo);
    expect(stdin.end).toHaveBeenCalledWith(photo);
    expect(execFile).toHaveBeenCalledWith(
      'tesseract',
      ['stdin', 'stdout', '-l', 'eng', '--psm', '6'],
      {
        env: { NODE_ENV: process.env.NODE_ENV, OMP_THREAD_LIMIT: '1' },
        timeout: 10_000,
        killSignal: 'SIGKILL',
        maxBuffer: 32 * 1024,
        encoding: 'utf8',
      },
      expect.any(Function)
    );
  });

  it('bounds concurrent work, suppresses diagnostics and releases failed slots', async () => {
    const { stdin, kill } = engine('Batch: partial', new Error('private stderr'));
    engine('');
    const failed = readStockLabel(photo);
    stdin.emit('error', new Error('pipe closed'));
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    const second = readStockLabel(photo);
    const busy = readStockLabel(photo);
    await expect(failed).rejects.toThrow('Could not read the stock label.');
    await expect(second).resolves.toEqual(empty);
    await expect(busy).rejects.toThrow('busy');
    expect(execFile).toHaveBeenCalledTimes(2);
    engine('');
    await expect(readStockLabel(photo)).resolves.toEqual(empty);
  });
});
