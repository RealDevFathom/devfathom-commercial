// IMP-AUTH-02 — dependency-free TOTP (RFC 6238) + recovery codes, built on Node
// crypto. No third-party 2FA library (keeps the lockfile clean and the security-
// sensitive surface auditable). SHA-1 / 6 digits / 30s period — the defaults every
// authenticator app (Google Authenticator, Authy, 1Password, …) assumes.

import { createHmac, randomBytes, createHash, timingSafeEqual } from 'node:crypto';

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; // RFC 4648 base32
const PERIOD_SECONDS = 30;
const DIGITS = 6;

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of clean) {
    const idx = B32_ALPHABET.indexOf(c);
    if (idx === -1) continue; // skip stray chars
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A fresh base32 TOTP secret (160 bits, the RFC-recommended length for SHA-1). */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

function hotp(secret: Buffer, counter: number): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', secret).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return (bin % 10 ** DIGITS).toString().padStart(DIGITS, '0');
}

/**
 * The time step a 6-digit TOTP matches, allowing ±`window` steps of clock skew
 * (default ±1 step = ±30s), or null when it matches none. Every candidate step is
 * compared in constant time. Callers that must make a code single use record the
 * returned step and refuse any step at or below it.
 */
export function matchTotpStep(
  secretB32: string,
  token: string,
  window = 1,
  nowMs = Date.now()
): number | null {
  const t = (token ?? '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(t)) return null;
  const secret = base32Decode(secretB32);
  if (secret.length === 0) return null;
  const counter = Math.floor(nowMs / 1000 / PERIOD_SECONDS);
  const candidate = Buffer.from(t);
  let matched: number | null = null;
  for (let w = -window; w <= window; w++) {
    const expected = Buffer.from(hotp(secret, counter + w));
    if (expected.length === candidate.length && timingSafeEqual(expected, candidate))
      matched ??= counter + w;
  }
  return matched;
}

/**
 * Verify a 6-digit TOTP against a base32 secret, allowing ±`window` steps of
 * clock skew (default ±1 step = ±30s). Constant-time digit comparison.
 */
export function verifyTotp(
  secretB32: string,
  token: string,
  window = 1,
  nowMs = Date.now()
): boolean {
  return matchTotpStep(secretB32, token, window, nowMs) !== null;
}

/** otpauth:// URI for QR/manual entry into an authenticator app. */
export function totpAuthUri(email: string, secretB32: string, issuer = 'DevFathom'): string {
  const label = encodeURIComponent(`${issuer}:${email}`);
  return `otpauth://totp/${label}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${PERIOD_SECONDS}`;
}

/** N human-friendly recovery codes (plaintext, shown once) + their SHA-256 hashes. */
export function generateRecoveryCodes(count = 10): { codes: string[]; hashes: string[] } {
  const codes: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < count; i++) {
    // 10 hex chars, dash-grouped for readability (e.g. "a1b2c-3d4e5").
    const raw = randomBytes(5).toString('hex');
    const code = `${raw.slice(0, 5)}-${raw.slice(5)}`;
    codes.push(code);
    hashes.push(hashRecoveryCode(code));
  }
  return { codes, hashes };
}

/**
 * The stored form of a typed recovery code. Ten hex characters typed with a space, a different
 * dash or no separator at all are put back into "xxxxx-xxxxx", the form the stored hash was
 * made from. Anything else keeps the old normalisation, so it can never match by accident.
 */
export function normalizeRecoveryCode(code: string): string {
  const lowered = code.trim().toLowerCase();
  const compact = lowered.replace(/[\s\-_\u2010-\u2015\u2212]+/g, '');
  if (/^[0-9a-f]{10}$/.test(compact)) return `${compact.slice(0, 5)}-${compact.slice(5)}`;
  return lowered.replace(/\s+/g, '');
}

/** SHA-256 of a normalized recovery code — codes are high-entropy, so a fast hash is fine. */
export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(normalizeRecoveryCode(code)).digest('hex');
}
