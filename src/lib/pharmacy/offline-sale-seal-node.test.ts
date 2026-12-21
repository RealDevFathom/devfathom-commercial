// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { counterSaleSealer, importCounterSigningKey } from './counter-device-signing';
import { offlineSaleSealMessage, type SealableSale } from './offline-sale-seal';
import {
  nodeSealDigest,
  offlineSaleSealValid,
  recordedSaleSealHash,
  sealMessageHash,
  sealOfflineSale,
} from './offline-sale-seal-node';

const scope = {
  organizationId: 'test-business',
  branchId: 'test-branch',
  deviceId: 'test-counter',
};
const deviceSecret = `pcd_${'A'.repeat(43)}`;
const sale: SealableSale = {
  sequence: 1,
  idempotencyKey: 'test-sale',
  action: 'OTC_SALE',
  leasedReceipt: {
    leaseId: 'test-lease',
    receiptNumber: 1,
    originalSaleAt: '2026-10-01T04:00:00.123Z',
  },
  snapshots: [
    {
      envelope: { kind: 'RULES', version: 1, payloadHash: 'c'.repeat(64) },
      payload: { operator: { userId: 'test-operator' } },
    },
  ],
  lines: [
    {
      medicineId: 'test-medicine',
      presentationId: 'test-presentation',
      packLevelId: 'test-pack',
      saleUnit: 'UNIT',
      quantity: 1,
      canonicalUnitsPerSaleUnit: 1,
      inventoryLotId: 'test-lot',
      stockLocationId: 'test-location',
    },
  ],
  amountMinor: 101,
  cashReceivedMinor: 200,
};
const firstLink = { previousHash: null, lineTotalsMinor: [101] };

describe('Node seal digests', () => {
  // Fixed SHA-256 and HMAC-SHA256 vectors calculated independently from the UTF-8 bytes.
  it.each([
    [
      '',
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      '0ddd9948d55bc67a79c65035844131be046d1a0440b897a60c84d6d4318db348',
    ],
    [
      'test café 🧾',
      '7b351b0e7b9ec63938d0e90b7ca14a34f18f8a251e36fd01e42c22742b6e870a',
      'cb985b53036ef7947b284b2da0f52560e2c29ae4ce782e4f1a9d320ddd68fc02',
    ],
  ])('matches the independent digest vector for %j', (message, hash, signature) => {
    expect(sealMessageHash(message)).toBe(hash);
    expect(nodeSealDigest(message, 'local-test-key')).toEqual({ hash, signature });
  });
});

describe('Node sale seals', () => {
  it('matches the browser digest for the same scope, sale, and snapshot operator', async () => {
    const key = await importCounterSigningKey(deviceSecret);
    const message = offlineSaleSealMessage(scope, sale, firstLink, 'test-operator');
    const browser = await counterSaleSealer(key)(message);
    const sealed = sealOfflineSale(scope, sale, firstLink, deviceSecret);
    expect(sealed).toEqual({
      hash: browser.hash,
      seal: { ...firstLink, signature: browser.signature },
    });
    expect(offlineSaleSealValid(scope, sale, sealed.seal, deviceSecret)).toBe(true);
    expect(recordedSaleSealHash(scope, { ...sale, seal: firstLink })).toBe(browser.hash);
  });

  it('returns no recorded hash for a legacy sale with a missing or null seal', () => {
    expect(recordedSaleSealHash(scope, sale)).toBeNull();
    expect(recordedSaleSealHash(scope, { ...sale, seal: null })).toBeNull();
  });

  it('copies the line totals and binds the next sale to the prior hash and exact timestamp', () => {
    const first = sealOfflineSale(scope, sale, firstLink, deviceSecret);
    const secondSale = {
      ...sale,
      sequence: 2,
      idempotencyKey: 'test-sale-two',
      leasedReceipt: { ...sale.leasedReceipt, receiptNumber: 2 },
    };
    const totals = [101];
    const second = sealOfflineSale(
      scope,
      secondSale,
      { previousHash: first.hash, lineTotalsMinor: totals },
      deviceSecret
    );
    totals[0] = 999;
    expect(second.seal.previousHash).toBe(first.hash);
    expect(second.seal.lineTotalsMinor).toEqual([101]);
    expect(recordedSaleSealHash(scope, { ...secondSale, seal: second.seal })).toBe(second.hash);
    expect(offlineSaleSealValid(scope, secondSale, second.seal, deviceSecret)).toBe(true);

    const oneMillisecondLater = {
      ...secondSale,
      leasedReceipt: { ...secondSale.leasedReceipt, originalSaleAt: '2026-10-01T04:00:00.124Z' },
    };
    const later = sealOfflineSale(scope, oneMillisecondLater, second.seal, deviceSecret);
    expect(later.hash).not.toBe(second.hash);
    expect(later.seal.signature).not.toBe(second.seal.signature);
  });

  it.each([0, Number.MAX_SAFE_INTEGER])('preserves %s minor units exactly', (amountMinor) => {
    const boundarySale = { ...sale, amountMinor, cashReceivedMinor: amountMinor };
    const input = { previousHash: null, lineTotalsMinor: [amountMinor] };
    const sealed = sealOfflineSale(scope, boundarySale, input, deviceSecret);
    expect(sealed.seal.lineTotalsMinor).toEqual([amountMinor]);
    expect(offlineSaleSealMessage(scope, boundarySale, input, 'test-operator')).toContain(
      `"lineTotalMinor":${amountMinor}`
    );
    expect(offlineSaleSealValid(scope, boundarySale, sealed.seal, deviceSecret)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['short', 'a'.repeat(63)],
    ['long', 'a'.repeat(65)],
    ['uppercase', 'A'.repeat(64)],
    ['not hex', 'g'.repeat(64)],
    ['well-formed but different', '0'.repeat(64)],
  ])('refuses a %s signature', (_label, signature) => {
    expect(offlineSaleSealValid(scope, sale, { ...firstLink, signature }, deviceSecret)).toBe(
      false
    );
  });

  it('refuses the same seal under a different business, branch, counter, or key', () => {
    const { seal } = sealOfflineSale(scope, sale, firstLink, deviceSecret);
    for (const wrongScope of [
      { ...scope, organizationId: 'other-test-business' },
      { ...scope, branchId: 'other-test-branch' },
      { ...scope, deviceId: 'other-test-counter' },
    ]) {
      expect(offlineSaleSealValid(wrongScope, sale, seal, deviceSecret)).toBe(false);
    }
    expect(offlineSaleSealValid(scope, sale, seal, `pcd_${'B'.repeat(43)}`)).toBe(false);
  });
});
