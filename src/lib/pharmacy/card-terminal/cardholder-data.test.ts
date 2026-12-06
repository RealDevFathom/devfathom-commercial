import { describe, expect, it } from 'vitest';
import {
  assertNoCardholderData,
  CARDHOLDER_DATA_KEY_LIST,
  CardholderDataError,
  redactForLog,
  SECRET_KEY_LIST,
} from './cardholder-data';

const cardKeys = [
  'pan',
  'primaryaccountnumber',
  'cardnumber',
  'cardno',
  'cvv',
  'cvv2',
  'cvc',
  'cvc2',
  'cid',
  'track',
  'track1',
  'track2',
  'magstripe',
  'pin',
  'pinblock',
  'track3',
  'expiry',
  'expirydate',
  'cardexpiry',
  'expdate',
  'securitycode',
  'cardsecuritycode',
  'cardholdername',
  'emvtlv',
  'iccdata',
];
const secretKeys = [
  'apikey',
  'secret',
  'clientsecret',
  'secretkey',
  'privatekey',
  'password',
  'passphrase',
  'token',
  'accesstoken',
  'refreshtoken',
  'authorization',
  'merchantkey',
  'terminalkey',
  'sessionkey',
  'signingkey',
];

function expectRefusal(input: unknown, reason: CardholderDataError['reason']) {
  expect(() => assertNoCardholderData(input)).toThrow(CardholderDataError);
  expect(() => assertNoCardholderData(input)).toThrow(
    expect.objectContaining({ name: 'CardholderDataError', message: reason, reason })
  );
}

describe('cardholder data guard', () => {
  it('publishes the frozen card and secret key lists', () => {
    expect([...CARDHOLDER_DATA_KEY_LIST].sort()).toEqual([...cardKeys].sort());
    expect([...SECRET_KEY_LIST].sort()).toEqual([...secretKeys].sort());
    expect(Object.isFrozen(CARDHOLDER_DATA_KEY_LIST)).toBe(true);
    expect(Object.isFrozen(SECRET_KEY_LIST)).toBe(true);
  });

  it.each(cardKeys)('refuses and redacts the card key %s even with an empty value', (key) => {
    const input = { nested: [{ [key]: null }] };
    expectRefusal(input, 'CARDHOLDER_DATA_FIELD');
    expect(redactForLog(input)).toEqual({ nested: [{ [key]: '[REDACTED]' }] });
  });

  it.each(secretKeys)('refuses and redacts the secret key %s even with an empty value', (key) => {
    const input = { nested: [{ [key]: '' }] };
    expectRefusal(input, 'SECRET_FIELD');
    expect(redactForLog(input)).toEqual({ nested: [{ [key]: '[REDACTED]' }] });
  });

  it.each([
    ['CaRd-NuMbEr', 'CARDHOLDER_DATA_FIELD'],
    ['PIN block', 'CARDHOLDER_DATA_FIELD'],
    ['Api_Key', 'SECRET_FIELD'],
    ['Access.Token', 'SECRET_FIELD'],
  ] as const)(
    'normalizes %s for matching but keeps the original key in the redacted copy',
    (key, reason) => {
      const input = [{ [key]: 'synthetic-placeholder' }];
      expectRefusal(input, reason);
      expect(redactForLog(input)).toEqual([{ [key]: '[REDACTED]' }]);
      expect(input).toEqual([{ [key]: 'synthetic-placeholder' }]);
    }
  );

  it('preserves safe terminal metadata, an empty payload and short digit strings', () => {
    const terminal = {
      cardBrand: 'VISA',
      cardLast4: '0000',
      reference: '000000000000',
      tokenType: 'placeholder',
      details: [null, undefined, '', 0, -1, false, {}, []],
    };
    for (const input of [terminal, null, undefined, '', [], {}, 0, -1, false]) {
      expect(() => assertNoCardholderData(input)).not.toThrow();
      expect(redactForLog(input)).toEqual(input);
    }
    expect(redactForLog(terminal)).not.toBe(terminal);
  });

  it.each([13, 19, 20])('refuses and masks synthetic digit strings of length %i', (length) => {
    const digits = '0'.repeat(length);
    expectRefusal(digits, 'CARDHOLDER_DATA_VALUE');
    expectRefusal({ batches: [[{ reference: digits }]] }, 'CARDHOLDER_DATA_VALUE');
    expect(redactForLog({ batches: [[{ reference: digits }]] })).toEqual({
      batches: [[{ reference: '[REDACTED_PAN]' }]],
    });
  });

  it('detects clearly synthetic Unicode decimal digits at the same minimum guard boundary', () => {
    expect(() => assertNoCardholderData('０'.repeat(12))).not.toThrow();
    expectRefusal('０'.repeat(13), 'CARDHOLDER_DATA_VALUE');
  });
});

describe('terminal log redaction', () => {
  it('masks multiple card-like values in a message while keeping the surrounding text and short references', () => {
    const input = 'ref 000000000000; failed 0000-0000-0000-0000 then 0000 0000 0000 0000';
    expect(redactForLog(input)).toBe('ref 000000000000; failed [REDACTED_PAN] then [REDACTED_PAN]');
  });

  it('retains only the error name and masked message, without stack or cause', () => {
    const error = new TypeError('terminal failure: 0000000000000', { cause: 'synthetic detail' });
    expect(redactForLog(error)).toEqual({
      name: 'TypeError',
      message: 'terminal failure: [REDACTED_PAN]',
    });
  });

  it('keeps depth eight and truncates deeper data, including entries in arrays', () => {
    const nest = (depth: number, leaf: unknown): unknown =>
      depth === 0 ? leaf : [nest(depth - 1, leaf)];
    expect(redactForLog(nest(8, 'retained'))).toEqual(nest(8, 'retained'));
    expect(redactForLog(nest(9, 'not retained'))).toEqual(nest(9, '[TRUNCATED]'));
    expect(redactForLog({ status: 'retained' }, 9)).toBe('[TRUNCATED]');
  });
});
