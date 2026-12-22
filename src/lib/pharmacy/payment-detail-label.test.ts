import { describe, expect, it } from 'vitest';

import { receiptTenderLine } from './counter-receipt';
import { aggregateTenderTotals, MANUAL_CARD_PROVIDER, paymentDetailLabel } from './manual-payments';

const transfer = { type: 'BANK_TRANSFER', amountMinor: 1250 };
const paymentPhoto = { id: 'photo' };
const references = [
  'Photo attached',
  'No transfer details',
  'Reference unavailable',
  '  IBFT/2026-001  ',
  'IBFT · Photo attached',
  'IBFT "A" · Photo attached',
];

describe('bank transfer payment details', () => {
  it.each(references)(
    'quotes the validated reference %j separately from photo status',
    (providerRef) => {
      const tender = { ...transfer, providerRef };
      const expected = `Reference ${JSON.stringify(providerRef.trim())}`;
      expect(paymentDetailLabel(tender)).toBe(expected);
      expect(paymentDetailLabel({ ...tender, paymentPhoto })).toBe(`${expected} · Photo attached`);
    }
  );

  it('distinguishes a typed suffix from an actual photo in tender totals', () => {
    const [total] = aggregateTenderTotals(
      [
        { ...transfer, id: 'typed', providerRef: 'IBFT · Photo attached' },
        { ...transfer, id: 'actual', providerRef: 'IBFT', paymentPhoto },
      ],
      []
    );
    expect(total.details).toEqual([
      { id: 'typed', amountMinor: 1250, label: 'Reference "IBFT · Photo attached"' },
      { id: 'actual', amountMinor: 1250, label: 'Reference "IBFT" · Photo attached' },
    ]);
  });

  it('preserves missing details, photo-only evidence and redaction', () => {
    expect(paymentDetailLabel(transfer)).toBe('No transfer details');
    expect(paymentDetailLabel({ ...transfer, paymentPhoto })).toBe('Photo attached');
    const invalid = { ...transfer, providerRef: '4111.1111.1111.1111' };
    expect(paymentDetailLabel(invalid)).toBe('Reference unavailable');
    expect(paymentDetailLabel({ ...invalid, paymentPhoto })).toBe(
      'Reference unavailable · Photo attached'
    );
  });

  it.each([
    ['en', 'Bank transfer: 12.50', 'No transfer details'],
    ['ur', 'بینک منتقلی: ۱۲٫۵۰', 'بینک ٹرانسفر کی تفصیلات درج نہیں'],
  ] as const)('prints only genuine missing details on %s receipts', (locale, plain, missing) => {
    const line = (paymentDetails: string | null) =>
      receiptTenderLine(
        { ...transfer, tenderId: 'transfer', changeGivenMinor: null, paymentDetails },
        locale
      );
    expect(line(paymentDetailLabel(transfer))).toBe(`${plain} (${missing})`);
    expect(line(paymentDetailLabel({ ...transfer, paymentPhoto }))).toBe(plain);
    for (const providerRef of references) {
      expect(line(paymentDetailLabel({ ...transfer, providerRef }))).toBe(plain);
    }
  });

  it('keeps manual card and wallet labels unchanged', () => {
    const card = { type: 'CARD', provider: MANUAL_CARD_PROVIDER };
    expect(paymentDetailLabel(card)).toBe('No slip details');
    expect(paymentDetailLabel({ ...card, providerRef: '1234', approvalCode: 'A9' })).toBe(
      '1234 · A9'
    );
    expect(paymentDetailLabel({ type: 'RAAST', providerRef: '1234' })).toBeNull();
  });

  it('keeps Urdu readable and escapes direction and line controls before photo status', () => {
    const providerRef = 'ادائیگی "\u202eA\u2028B\u2029C\nD"';
    expect(paymentDetailLabel({ ...transfer, providerRef, paymentPhoto })).toBe(
      String.raw`Reference "ادائیگی \"\u202eA\u2028B\u2029C\nD\"" · Photo attached`
    );
  });
});
