import { hashSync } from 'bcryptjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const limits = vi.hoisted(() => ({ rateLimit: vi.fn(), refundRateLimit: vi.fn() }));
vi.mock('@/lib/rate-limit', () => limits);

import {
  requirePasswordReauthentication,
  tooManyAttemptsMessage,
} from './password-reauthentication';

const db = {
  user: { findFirst: vi.fn(async () => ({ password: hashSync('right password', 4) })) },
} as never;
const input = { organizationId: 'org', userId: 'u1', purpose: 'approval-authenticator' };

beforeEach(() => {
  vi.clearAllMocks();
  limits.rateLimit.mockResolvedValue({ ok: true, retryAfter: 0 });
});

describe('password re-entry limit', () => {
  it('gives a correct password back when the caller asks, so only wrong ones count', async () => {
    const reservation = { ok: true, retryAfter: 0, windowStartedAt: new Date() };
    limits.rateLimit.mockResolvedValue(reservation);
    await requirePasswordReauthentication(db, {
      ...input,
      password: 'right password',
      refundOnSuccess: true,
    });
    expect(limits.refundRateLimit).toHaveBeenCalledWith(
      'approval-authenticator-reauth:u1',
      900_000,
      reservation
    );
  });

  it('never gives a wrong password back, and by default gives nothing back', async () => {
    await expect(
      requirePasswordReauthentication(db, { ...input, password: 'nope', refundOnSuccess: true })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await requirePasswordReauthentication(db, { ...input, password: 'right password' });
    expect(limits.refundRateLimit).not.toHaveBeenCalled();
  });

  it('tells a locked-out member how long to wait, without checking the password', async () => {
    limits.rateLimit.mockResolvedValue({ ok: false, retryAfter: 301 });
    await expect(
      requirePasswordReauthentication(db, { ...input, password: 'right password' })
    ).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many attempts. Try again in 6 minutes.',
    });
    expect(
      (db as { user: { findFirst: ReturnType<typeof vi.fn> } }).user.findFirst
    ).not.toHaveBeenCalled();
  });

  it('words the wait plainly', () => {
    expect(tooManyAttemptsMessage(30)).toBe('Too many attempts. Try again in 1 minute.');
    expect(tooManyAttemptsMessage(undefined)).toBe('Too many attempts. Try again later.');
  });
});
