import 'server-only';

import { compare } from 'bcryptjs';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { rateLimit, refundRateLimit } from '@/lib/rate-limit';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const REAUTH_WINDOW_MS = 15 * 60_000;

/** "Too many attempts" with how long to wait, in plain words. */
export function tooManyAttemptsMessage(retryAfterSeconds?: number): string {
  if (!retryAfterSeconds || !Number.isFinite(retryAfterSeconds) || retryAfterSeconds <= 0)
    return 'Too many attempts. Try again later.';
  const minutes = Math.ceil(retryAfterSeconds / 60);
  return `Too many attempts. Try again in ${minutes === 1 ? '1 minute' : `${minutes} minutes`}.`;
}

/** The signed-in member's current password, typed again. */
export const currentPasswordInput = z.string().min(1).max(200);

/**
 * DEV-879 / DEV-931 — changing which factor approves money, stock and controlled-drug actions
 * (an approval authenticator, a personal PIN) needs more than a live session: the member
 * re-enters their current account password, an independent factor a stolen session does not
 * carry. Checked on the server against the stored hash; attempts are rate limited per member
 * and per `purpose`.
 */
export async function requirePasswordReauthentication(
  db: ScopedDb,
  input: {
    organizationId: string;
    userId: string;
    password: string;
    purpose: string;
    /** Give the attempt back when the password is right, so only wrong passwords count. */
    refundOnSuccess?: boolean;
  }
): Promise<void> {
  const { organizationId, userId } = input;
  const key = `${input.purpose}-reauth:${userId}`;
  // Counted before the password is checked, so parallel guesses cannot out-run the limit.
  const attempt = await rateLimit(key, 5, REAUTH_WINDOW_MS);
  if (!attempt.ok)
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: tooManyAttemptsMessage(attempt.retryAfter),
    });
  const user = await db.user.findFirst({
    where: { id: userId, organizationId, status: 'ACTIVE' },
    select: { password: true },
  });
  if (!user?.password || !(await compare(input.password, user.password)))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Your current password is incorrect.' });
  if (input.refundOnSuccess) await refundRateLimit(key, REAUTH_WINDOW_MS, attempt);
}
