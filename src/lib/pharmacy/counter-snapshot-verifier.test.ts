// @vitest-environment node
import { createHash, generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FIXTURE_SCOPE,
  fixturePublicKey,
  signedSnapshot,
} from '@/lib/test-support/pharmacy-offline-snapshots';
import {
  base64UrlBytes,
  browserSnapshotPayloadHash,
  ed25519Supported,
  webCryptoSnapshotVerifier,
} from './counter-snapshot-verifier';

const issuedAt = new Date('2026-11-19T08:00:00.123Z');
const input = () => ({
  ...signedSnapshot('CATALOG', [], { issuedAt, version: Number.MAX_SAFE_INTEGER }),
  publicKey: fixturePublicKey(),
});
const sized = (length: number) => Buffer.alloc(length).toString('base64url');

afterEach(() => vi.unstubAllGlobals());

describe('base64UrlBytes', () => {
  it.each([
    ['', []],
    ['AA', [0]],
    ['-_8', [251, 255]],
    ['AAAA', [0, 0, 0]],
  ])('decodes unpadded %j', (encoded, expected) => {
    expect(base64UrlBytes(encoded)).toEqual(Uint8Array.from(expected));
  });

  it.each(['A', 'AA=', '+/8', 'A A', 'AA\n', 'é'])('rejects malformed %j', (encoded) => {
    expect(base64UrlBytes(encoded)).toBeNull();
  });
});

describe('WebCrypto availability and payload hashes', () => {
  it('probes the browser using only a raw 32-byte public key with verify usage', async () => {
    const subtle = globalThis.crypto.subtle;
    const importKey = vi.spyOn(subtle, 'importKey');
    try {
      await expect(ed25519Supported()).resolves.toBe(true);
      expect(importKey).toHaveBeenCalledExactlyOnceWith(
        'raw',
        new Uint8Array(32),
        { name: 'Ed25519' },
        false,
        ['verify']
      );
    } finally {
      importKey.mockRestore();
    }
  });

  it('reports an unsupported algorithm when import rejects', async () => {
    const subtle = {
      importKey: vi.fn().mockRejectedValue(new DOMException('Not supported', 'NotSupportedError')),
    } as unknown as SubtleCrypto;
    await expect(ed25519Supported(subtle)).resolves.toBe(false);
  });

  it('refuses to probe, hash, or verify when the browser has no SubtleCrypto', async () => {
    vi.stubGlobal('crypto', {});
    await expect(ed25519Supported()).resolves.toBe(false);
    await expect(browserSnapshotPayloadHash([])).rejects.toThrow(
      'cannot check the signed price list'
    );
    await expect(webCryptoSnapshotVerifier().verify(input())).resolves.toBe(false);
  });

  it.each([
    { payload: [], canonical: '[]' },
    { payload: '', canonical: '""' },
    { payload: null, canonical: 'null' },
    {
      payload: {
        z: [0, -2, Number.MAX_SAFE_INTEGER, 1.25],
        a: { z: 'é', a: true },
        unset: undefined,
      },
      canonical: '{"a":{"a":true,"z":"é"},"z":[0,-2,9007199254740991,1.25]}',
    },
  ])('hashes the canonical UTF-8 bytes for $canonical', async ({ payload, canonical }) => {
    const expected = createHash('sha256').update(canonical, 'utf8').digest('hex');
    await expect(browserSnapshotPayloadHash(payload, globalThis.crypto.subtle)).resolves.toBe(
      expected
    );
  });

  it.each([Infinity, -Infinity, NaN])('refuses a non-finite payload number %s', async (value) => {
    await expect(browserSnapshotPayloadHash({ value })).rejects.toThrow('non-finite number');
  });

  it('propagates a digest failure instead of returning a hash', async () => {
    const subtle = {
      digest: vi.fn().mockRejectedValue(new Error('Digest failed')),
    } as unknown as SubtleCrypto;
    await expect(browserSnapshotPayloadHash([], subtle)).rejects.toThrow('Digest failed');
  });
});

describe('webCryptoSnapshotVerifier', () => {
  it('verifies a genuinely signed envelope at the maximum safe version, with no local clock check', async () => {
    vi.useFakeTimers();
    try {
      const snapshot = input();
      const verifier = webCryptoSnapshotVerifier();
      for (const now of [
        issuedAt.getTime() - 1,
        issuedAt.getTime(),
        Date.parse(snapshot.envelope.expiresAt),
      ]) {
        vi.setSystemTime(now);
        // The runtime, not the signature primitive, owns the validity window.
        await expect(verifier.verify(snapshot)).resolves.toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['publicKey', 'AA='],
    ['publicKey', ''],
    ['publicKey', sized(31)],
    ['publicKey', sized(33)],
    ['signature', 'AA='],
    ['signature', ''],
    ['signature', sized(63)],
    ['signature', sized(65)],
  ])('refuses malformed or wrong-length %s without importing a key (%j)', async (field, value) => {
    const importKey = vi.fn();
    const subtle = { importKey } as unknown as SubtleCrypto;
    await expect(
      webCryptoSnapshotVerifier(subtle).verify({ ...input(), [field]: value })
    ).resolves.toBe(false);
    expect(importKey).not.toHaveBeenCalled();
  });

  it('refuses a correctly sized but unrelated public key', async () => {
    const { publicKey } = generateKeyPairSync('ed25519');
    const unrelated = publicKey.export({ format: 'jwk' }).x!;
    await expect(
      webCryptoSnapshotVerifier().verify({ ...input(), publicKey: unrelated })
    ).resolves.toBe(false);
  });

  it.each([
    ['branch', { ...FIXTURE_SCOPE, branchId: 'other-synthetic-branch' }],
    ['business', { ...FIXTURE_SCOPE, organizationId: 'other-synthetic-business' }],
  ])('does not match signatures from another synthetic %s', async (_label, scope) => {
    const snapshot = input();
    const other = signedSnapshot('CATALOG', [], {
      issuedAt,
      version: Number.MAX_SAFE_INTEGER,
      scope,
    });
    await expect(
      webCryptoSnapshotVerifier().verify({ ...snapshot, signature: other.signature })
    ).resolves.toBe(false);
  });

  it('shares a pending key import across checks but runs each verification', async () => {
    const key = {} as CryptoKey;
    const importKey = vi.fn().mockResolvedValue(key);
    const verify = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const verifier = webCryptoSnapshotVerifier({ importKey, verify } as unknown as SubtleCrypto);
    const snapshot = input();

    await expect(
      Promise.all([verifier.verify(snapshot), verifier.verify(snapshot)])
    ).resolves.toEqual([true, false]);
    expect(importKey).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(verify).toHaveBeenCalledWith(
      { name: 'Ed25519' },
      key,
      expect.any(ArrayBuffer),
      expect.any(ArrayBuffer)
    );
  });

  it('fails closed and caches a rejected key import', async () => {
    const importKey = vi.fn().mockRejectedValue(new Error('Unsupported key'));
    const verify = vi.fn();
    const verifier = webCryptoSnapshotVerifier({ importKey, verify } as unknown as SubtleCrypto);
    const snapshot = input();
    await expect(verifier.verify(snapshot)).resolves.toBe(false);
    await expect(verifier.verify(snapshot)).resolves.toBe(false);
    expect(importKey).toHaveBeenCalledTimes(1);
    expect(verify).not.toHaveBeenCalled();
  });

  it('fails closed when SubtleCrypto cannot verify an imported key', async () => {
    const subtle = {
      importKey: vi.fn().mockResolvedValue({}),
      verify: vi.fn().mockRejectedValue(new Error('Verification failed')),
    } as unknown as SubtleCrypto;
    await expect(webCryptoSnapshotVerifier(subtle).verify(input())).resolves.toBe(false);
    expect(subtle.verify).toHaveBeenCalledTimes(1);
  });
});
