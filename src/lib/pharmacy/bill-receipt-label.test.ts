import { describe, expect, it } from 'vitest';

import { billReceiptLabel } from './bill-receipt-label';

describe('billReceiptLabel', () => {
  const createdAt = new Date('2026-12-01T09:00:00.000Z');

  it('shows an unissued bill opening time on the shop clock, not as raw UTC', () => {
    const label = billReceiptLabel({ receiptNumber: null, createdAt }, 'Asia/Karachi');
    expect(label).toBe('Receipt unissued · Opened 1 Dec 2026, 2:00 PM PKT');
    expect(label).not.toMatch(/UTC|\.\d{3}Z?|T\d{2}:/);
  });

  it('falls back to the Karachi shop clock when the organisation stores no zone', () => {
    expect(billReceiptLabel({ receiptNumber: null, createdAt }, null)).toContain('2:00 PM PKT');
  });

  it('uses the organisation zone when one is stored', () => {
    expect(billReceiptLabel({ receiptNumber: null, createdAt }, 'Asia/Dubai')).toContain('1:00 PM');
  });

  it('names an issued bill by its receipt number', () => {
    expect(billReceiptLabel({ receiptNumber: 'R-12', createdAt }, 'Asia/Karachi')).toBe(
      'Receipt R-12'
    );
  });
});
