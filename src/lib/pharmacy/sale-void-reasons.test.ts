import { describe, expect, it } from 'vitest';

import {
  SALE_VOID_NOTE_MAX_LENGTH,
  SALE_VOID_REASON_CODES,
  SALE_VOID_REASONS,
  saleVoidReasonSchema,
  saleVoidReasonText,
} from './sale-void-reasons';

const standardReasons = [
  ['CUSTOMER_CHANGED_MIND', 'Customer changed their mind'],
  ['WRONG_ITEMS', 'Wrong items scanned'],
  ['DUPLICATE_BILL', 'Duplicate bill'],
  ['CUSTOMER_LEFT', 'Customer left without paying'],
] as const;

describe('counter void reasons', () => {
  it('exposes only the supported choices in the order shown at the counter', () => {
    expect(SALE_VOID_REASON_CODES).toEqual([...standardReasons.map(([code]) => code), 'OTHER']);
    expect(SALE_VOID_REASONS).toEqual({ ...Object.fromEntries(standardReasons), OTHER: 'Other' });
  });

  it.each(standardReasons)('accepts %s without a note and stores its label', (code, label) => {
    const reason = saleVoidReasonSchema.parse({ code });
    expect(reason).toEqual({ code });
    expect(saleVoidReasonText(reason)).toBe(label);
  });

  it('trims a standard reason note and appends it to the stored label', () => {
    const reason = saleVoidReasonSchema.parse({ code: 'WRONG_ITEMS', note: '  Wrong size  ' });
    expect(reason.note).toBe('Wrong size');
    expect(saleVoidReasonText(reason)).toBe('Wrong items scanned: Wrong size');
  });

  it.each(['', ' \t\n '])('stores only the label for a blank optional note (%j)', (note) => {
    const reason = saleVoidReasonSchema.parse({ code: 'DUPLICATE_BILL', note });
    expect(reason.note).toBe('');
    expect(saleVoidReasonText(reason)).toBe('Duplicate bill');
  });

  it('stores the trimmed Other note without adding a label and accepts a one-character note', () => {
    const reason = saleVoidReasonSchema.parse({ code: 'OTHER', note: '  X  ' });
    expect(reason).toEqual({ code: 'OTHER', note: 'X' });
    expect(saleVoidReasonText(reason)).toBe('X');
  });

  it('falls back to the Other label when formatting an unvalidated record without a note', () => {
    expect(saleVoidReasonText({ code: 'OTHER' })).toBe('Other');
  });

  it.each([undefined, '', ' \t\n '])('refuses Other with a missing or blank note (%j)', (note) => {
    const result = saleVoidReasonSchema.safeParse(
      note === undefined ? { code: 'OTHER' } : { code: 'OTHER', note }
    );
    expect(result.error?.issues).toEqual([
      { code: 'custom', path: ['note'], message: 'Describe the reason for this void.' },
    ]);
  });

  it('accepts 200 characters after trimming and refuses 201', () => {
    expect(SALE_VOID_NOTE_MAX_LENGTH).toBe(200);
    const note = 'a'.repeat(200);
    expect(saleVoidReasonSchema.parse({ code: 'OTHER', note: `  ${note} ` }).note).toBe(note);
    expect(
      saleVoidReasonSchema.safeParse({ code: 'OTHER', note: `${note}a` }).error?.issues
    ).toEqual([expect.objectContaining({ code: 'too_big', path: ['note'], maximum: 200 })]);
  });

  it.each([
    ['a missing code', {}, 'invalid_value', ['code']],
    ['an unknown code', { code: 'NOT_LISTED' }, 'invalid_value', ['code']],
    ['an empty code', { code: '' }, 'invalid_value', ['code']],
    ['a numeric code', { code: 0 }, 'invalid_value', ['code']],
    ['a non-string note', { code: 'WRONG_ITEMS', note: -1 }, 'invalid_type', ['note']],
    ['a null note', { code: 'WRONG_ITEMS', note: null }, 'invalid_type', ['note']],
    ['an unknown field', { code: 'WRONG_ITEMS', reason: 'Wrong size' }, 'unrecognized_keys', []],
    ['a null payload', null, 'invalid_type', []],
    ['an array payload', [], 'invalid_type', []],
  ] as const)('refuses %s', (_label, input, code, path) => {
    expect(saleVoidReasonSchema.safeParse(input).error?.issues).toEqual([
      expect.objectContaining({ code, path }),
    ]);
  });
});
