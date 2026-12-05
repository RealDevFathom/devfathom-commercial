import { describe, expect, it } from 'vitest';
import { acceptedKey, goodsReceiptMovementKeys, quarantineKey } from './goods-receipt-keys';

describe('goods receipt movement keys', () => {
  it('preserves the distinct, persisted posting keys used for reversal and reads', () => {
    expect(acceptedKey('receipt-line-1')).toBe('pharmacy-receipt:receipt-line-1:accepted');
    expect(quarantineKey('receipt-line-1')).toBe('pharmacy-receipt:receipt-line-1:quarantine');
  });

  it('expands each line into an accepted/quarantine pair in input order', () => {
    const lines = Object.freeze(['line-2', 'line-1', 'line-2']);
    expect(goodsReceiptMovementKeys(lines)).toEqual([
      'pharmacy-receipt:line-2:accepted',
      'pharmacy-receipt:line-2:quarantine',
      'pharmacy-receipt:line-1:accepted',
      'pharmacy-receipt:line-1:quarantine',
      'pharmacy-receipt:line-2:accepted',
      'pharmacy-receipt:line-2:quarantine',
    ]);
    expect(lines).toEqual(['line-2', 'line-1', 'line-2']);
  });

  it('returns no movement keys when there are no receipt lines', () => {
    expect(goodsReceiptMovementKeys([])).toEqual([]);
  });

  it.each(['', '0', '-1', ' Line-01 ', 'line-00000000000000000000000001'])(
    'treats the line identifier %j as opaque without normalization',
    (id) => {
      expect(goodsReceiptMovementKeys([id])).toEqual([
        `pharmacy-receipt:${id}:accepted`,
        `pharmacy-receipt:${id}:quarantine`,
      ]);
    }
  );
});
