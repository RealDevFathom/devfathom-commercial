import { compare } from 'bcryptjs';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { router, protectedProcedure } from '../trpc';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import { annotateAudit } from '../audit';
import type { Prisma } from '@/generated/prisma/client';
import { currentPasswordInput } from '@/lib/password-reauthentication';
import { rateLimit, refundRateLimit } from '@/lib/rate-limit';
import {
  tenantLoginAccountKey,
  tenantLoginIpKey,
  TENANT_LOGIN_ACCOUNT_LIMIT,
  TENANT_LOGIN_IP_LIMIT,
  TENANT_LOGIN_WINDOW_MS,
} from '@/lib/auth/login-rate-limits';
import { trackSideEffect } from '@/lib/side-effects/scope';
import {
  generateTotpSecret,
  verifyTotp,
  totpAuthUri,
  hashRecoveryCode,
  generateRecoveryCodes,
} from '@/lib/totp';

const tokenInput = z.string().min(6).max(10);
const passwordInput = z.strictObject(
  { password: currentPasswordInput, token: z.string().min(6).max(20).optional() },
  { error: 'Enter your own account password.' }
);
const codeInput = passwordInput.extend({ token: tokenInput });

async function spendLoginAttempt(key: string, limit: number) {
  const attempt = await rateLimit(key, limit, TENANT_LOGIN_WINDOW_MS);
  if (!attempt.ok)
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many attempts. Try again later.',
    });
  return async () => {
    if (attempt.windowStartedAt)
      await refundRateLimit(key, TENANT_LOGIN_WINDOW_MS, attempt.windowStartedAt);
  };
}

const credentialChange = protectedProcedure
  .meta(refuseSupportSession)
  // Driver errors can contain query arguments. Only deliberate, public refusals
  // may pass through the request audit and the transport error logger.
  .use(async ({ next }) => {
    const result = await next();
    if (!result.ok && result.error.code === 'INTERNAL_SERVER_ERROR') {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Could not change two-factor authentication.',
      });
    }
    return result;
  })
  .input(passwordInput)
  .use(async ({ ctx, input, next }) => {
    const organizationId = ctx.organization?.id;
    if (
      !organizationId ||
      organizationId !== ctx.session.user.organizationId ||
      !ctx.session.user.id
    ) {
      throw new TRPCError({ code: 'FORBIDDEN' });
    }
    const account = await ctx.db.user.findUnique({
      where: { id: ctx.session.user.id, organizationId, status: 'ACTIVE' },
      select: {
        id: true,
        name: true,
        email: true,
        password: true,
        twoFactorSecret: true,
        twoFactorEnabledAt: true,
      },
    });
    if (account && !account.password) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Two-step verification for your account is managed by your sign-on provider.',
      });
    }
    const refundIp = await spendLoginAttempt(
      tenantLoginIpKey(ctx.requestMeta.ip),
      TENANT_LOGIN_IP_LIMIT
    );
    if (!account) throw new TRPCError({ code: 'FORBIDDEN' });
    const refundAccount = await spendLoginAttempt(
      tenantLoginAccountKey(organizationId, account.email),
      TENANT_LOGIN_ACCOUNT_LIMIT
    );
    if (!account.password || !(await compare(input.password, account.password))) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Your current password is incorrect.' });
    }
    // The write must still see the exact credentials and factor state that were verified.
    const guard = {
      id: account.id,
      organizationId,
      status: 'ACTIVE' as const,
      email: account.email,
      password: account.password,
      twoFactorSecret: account.twoFactorSecret,
      twoFactorEnabledAt: account.twoFactorEnabledAt,
    };
    const result = await next({ ctx: { ...ctx, account, guard } });
    if (result.ok) {
      await refundAccount();
      await refundIp();
    }
    return result;
  });

function requireSingleChange(result: { count: number }) {
  if (result.count !== 1)
    throw new TRPCError({ code: 'CONFLICT', message: 'Account settings changed. Start again.' });
}

async function queueChangeEmail(
  tx: Prisma.TransactionClient,
  account: { name: string; email: string },
  state: 'enabled' | 'disabled'
) {
  const subject = `Sign-in two-factor authentication ${state}`;
  const text = `Two-factor authentication was ${state} for your account. If you did not make this change, contact your workspace administrator immediately.`;
  const write = tx.outboundEffect
    .create({
      data: {
        kind: 'email',
        payload: {
          to: { email: account.email, name: account.name },
          subject,
          html: `<p>${text}</p>`,
          text,
        },
      },
      select: { id: true },
    })
    .then(() => undefined);
  trackSideEffect(write);
  await write;
}

export const twoFactorRouter = router({
  getStatus: protectedProcedure.query(async ({ ctx }) => {
    const user = await ctx.db.user.findUnique({
      where: { id: ctx.session.user.id },
      select: { twoFactorEnabledAt: true },
    });
    return { enabled: !!user?.twoFactorEnabledAt };
  }),

  beginEnrollment: credentialChange.mutation(async ({ ctx }) => {
    if (ctx.account.twoFactorEnabledAt)
      throw new TRPCError({ code: 'BAD_REQUEST', message: '2FA is already enabled.' });
    const secret = generateTotpSecret();
    requireSingleChange(
      await ctx.db.user.updateMany({ where: ctx.guard, data: { twoFactorSecret: secret } })
    );
    return { secret, otpauthUri: totpAuthUri(ctx.account.email, secret) };
  }),

  confirmEnrollment: credentialChange.input(codeInput).mutation(async ({ ctx, input }) => {
    const { account } = ctx;
    if (!account.twoFactorSecret)
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Start enrolment first.' });
    if (account.twoFactorEnabledAt)
      throw new TRPCError({ code: 'BAD_REQUEST', message: '2FA is already enabled.' });
    if (!verifyTotp(account.twoFactorSecret, input.token))
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'That code is incorrect. Try again.' });
    const { codes, hashes } = generateRecoveryCodes();
    await ctx.db.$transaction(async (tx) => {
      requireSingleChange(
        await tx.user.updateMany({ where: ctx.guard, data: { twoFactorEnabledAt: new Date() } })
      );
      await tx.twoFactorRecoveryCode.deleteMany({ where: { userId: account.id } });
      await tx.twoFactorRecoveryCode.createMany({
        data: hashes.map((codeHash) => ({ userId: account.id, codeHash })),
      });
      await queueChangeEmail(tx, account, 'enabled');
    });
    annotateAudit(ctx, {
      targetType: 'User',
      targetId: account.id,
      description: 'Enabled two-factor authentication',
      metadata: { twoFactor: 'enabled' },
    });
    return { recoveryCodes: codes };
  }),

  disable: credentialChange.input(passwordInput.required()).mutation(async ({ ctx, input }) => {
    const { account } = ctx;
    if (!account.twoFactorEnabledAt || !account.twoFactorSecret)
      throw new TRPCError({ code: 'BAD_REQUEST', message: '2FA is not enabled.' });
    const factorKind = verifyTotp(account.twoFactorSecret, input.token)
      ? 'authenticator'
      : 'recovery';
    await ctx.db.$transaction(async (tx) => {
      if (factorKind === 'recovery') {
        const used = await tx.twoFactorRecoveryCode.updateMany({
          where: { userId: account.id, codeHash: hashRecoveryCode(input.token), usedAt: null },
          data: { usedAt: new Date() },
        });
        if (used.count !== 1)
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid code.' });
      }
      requireSingleChange(
        await tx.user.updateMany({
          where: ctx.guard,
          data: { twoFactorSecret: null, twoFactorEnabledAt: null },
        })
      );
      await tx.twoFactorRecoveryCode.deleteMany({ where: { userId: account.id } });
      await queueChangeEmail(tx, account, 'disabled');
    });
    annotateAudit(ctx, {
      targetType: 'User',
      targetId: account.id,
      description: 'Disabled two-factor authentication',
      metadata: { twoFactor: 'disabled', factorKind },
    });
    return { success: true };
  }),

  recoveryStatus: protectedProcedure.query(async ({ ctx }) => {
    const remaining = await ctx.db.twoFactorRecoveryCode.count({
      where: { userId: ctx.session.user.id, usedAt: null },
    });
    return { remaining };
  }),
});
