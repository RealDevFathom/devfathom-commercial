import {
  demoSeatFromOrganizationId,
  isCanonicalDemoOrganization,
} from '@/lib/tenancy/demo-identity';
import NextAuth, { CredentialsSignin } from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import { compare } from 'bcryptjs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ipFromHeaders, recordAuthAudit } from '@/server/audit';
import { clearRateLimit, rateLimit, refundRateLimit } from '@/lib/rate-limit';
import { verifyTotp, hashRecoveryCode } from '@/lib/totp';
import {
  isTenantLifecycleAccessible,
  resolveOrganizationById,
  resolveOrganizationForRequest,
} from '@/lib/tenancy/host';
import { withTenantDb, withPlatformDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { parseCookie } from '@/lib/platform/security';
import { SSO_TICKET_COOKIE } from '@/lib/sso-ticket-cookie';
import { liveDemoAccessExpiry, type SessionInvalidReason } from '@/lib/auth/session-state';
import { DUMMY_PASSWORD_HASH, SIGNIN_ALLOWED_STATUSES } from '@/lib/auth/constants';
import { SESSION_UPDATE_AGE_SECONDS } from '@/lib/auth/session-cookie-throttle';
import { consumeLoginIntent, LOGIN_INTENT_COOKIE, peekLoginIntent } from '@/lib/auth/login-intent';
import {
  LOGIN_INTENT_RATE_WINDOW_MS,
  LOGIN_SELECT_RATE_LIMIT,
  LOGIN_SELECT_RATE_WINDOW_MS,
  loginIntentRateLimitKey,
  loginSelectRateLimitKey,
  tenantLoginIpKey,
  tenantLoginAccountKey,
  TENANT_LOGIN_ACCOUNT_LIMIT,
  TENANT_LOGIN_IP_LIMIT,
  TENANT_LOGIN_WINDOW_MS,
} from '@/lib/auth/login-rate-limits';
import { emailSchema } from '@/lib/email-address';
import { requestHost } from '@/lib/tenancy/host';
import { isSharedHost } from '@/lib/tenancy/host-routing';
import { getDemoSeatCount, isDemoEnabled } from '@/lib/demo/config';
import { DEMO_PERSONAS, demoPersonaForUser, demoPersonaUserRole } from '@/lib/demo/personas';

// Fail fast in production if the session-signing secret is missing, so the app
// can never run with unsigned/insecure sessions. (Dev lets NextAuth handle it.)
if (process.env.NODE_ENV === 'production' && !process.env.AUTH_SECRET) {
  throw new Error(
    'AUTH_SECRET is required in production. Generate one with `openssl rand -base64 33`.'
  );
}

const loginSchema = z.object({
  // D10: normalized at the schema layer, so the lookup below and every stored
  // address agree on one canonical form. Before this, `Alex@Company.com` could
  // not sign in at all: line 102 lowercased only the rate-limit key while the
  // query used the raw string against a case-sensitive unique index.
  email: emailSchema,
  password: z.string().min(1, 'Password is required'),
  // IMP-AUTH-02: a TOTP code or recovery code, required only when 2FA is enabled.
  totp: z.string().optional(),
});

// Distinguishable credentials error for a *deactivated* account. NextAuth/@auth
// surfaces the `code` to the client (in the redirect URL's `code` param, which the
// `next-auth/react` signIn helper exposes as `result.code` when `redirect:false`).
// We throw this ONLY after the password has been verified correct, so it never
// becomes an account-enumeration oracle for attackers who don't know the password.
class SuspendedError extends CredentialsSignin {
  code = 'suspended';
}

class OrganizationSuspendedError extends CredentialsSignin {
  code = 'organization_suspended';
}
class SsoRequiredError extends CredentialsSignin {
  code = 'sso_required';
}

// DEV-640: a tripped login limiter is not a wrong password. The limiter runs
// before any lookup or bcrypt compare and trips the same way for an address that
// does not exist, so the code reveals nothing about the account — the same
// reasoning as the shared host's 429 (src/app/api/login/route.ts). Without it a
// throttled user is told their correct password is wrong.
class RateLimitedError extends CredentialsSignin {
  code = 'rate_limited';
}

// IMP-AUTH-02: thrown ONLY after the password is verified correct, so 2FA state is
// never an enumeration oracle. '2fa_required' → the login form reveals the code
// field; '2fa_invalid' → the entered code was wrong.
class TwoFactorRequiredError extends CredentialsSignin {
  code = '2fa_required';
}
class TwoFactorInvalidError extends CredentialsSignin {
  code = '2fa_invalid';
}

// How long a JWT's cached role/status is trusted before being re-read from the DB.
// Revocation (tokenVersion) is checked on every read regardless (#1252).
const REVALIDATE_AFTER_MS = 60_000;

/**
 * DEV-961: whether the member holds an approver right of the shared approval path, decided
 * by the same permission engine the approval routes use. Refreshed at sign-in and with the
 * role at every revalidation. Fails closed (true) when it cannot be decided, so an approver
 * is never let through on a database error; the next revalidation corrects it.
 */
async function approvalApproverOf(
  tenantDb: ScopedDb,
  organizationId: string,
  userId: string
): Promise<boolean> {
  try {
    const { holdsAnyApprovalRight } = await import('@/lib/approval-authenticator-gate');
    return await holdsAnyApprovalRight(tenantDb, { organizationId, userId });
  } catch {
    return true;
  }
}

/**
 * DEV-961: the live part of the approval-authenticator gate, read on every request for an
 * approver: the organization still requires an authenticator and the member has none
 * enrolled. A missing value (an unreadable row) counts as required.
 */
function approvalAuthenticatorSetupRequiredOf(
  approver: boolean,
  row: {
    organization?: { requireApprovalAuthenticator?: boolean | null } | null;
    approvalAuthenticators?: readonly unknown[] | null;
  }
): boolean {
  if (!approver) return false;
  const required = row.organization?.requireApprovalAuthenticator !== false;
  return required && (row.approvalAuthenticators?.length ?? 0) === 0;
}

const APPROVAL_AUTHENTICATOR_GATE_SELECT = {
  organization: { select: { requireApprovalAuthenticator: true } },
  approvalAuthenticators: {
    where: { enabledAt: { not: null } },
    select: { id: true },
    take: 1,
  },
} as const;

// #1252: the cookie's expiry slides on every re-issue, so a session kept busy
// (a shared counter PC, or a copied cookie replayed periodically) would never
// end. This caps a session at this age from sign-in, however active it is.
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 8; // 8 hours

/**
 * IMP-AUTH-02: second factor. Enforced AFTER the password is proven correct (so
 * it never reveals whether an account exists or has 2FA). Accepts a TOTP code or
 * a single-use recovery code.
 *
 * Shared by the per-host credentials provider and the shared-host selection
 * provider, so the two can never enforce different second-factor rules.
 */
async function assertSecondFactor(
  tenantDb: ScopedDb,
  user: { id: string; twoFactorEnabledAt: Date | null; twoFactorSecret: string | null },
  submitted: unknown,
  audit: {
    organizationId: string;
    email: string;
    name: string | null;
    role: string | null;
    ip: string | null;
    userAgent: string | null;
  }
): Promise<void> {
  if (!user.twoFactorEnabledAt) return;

  const code = (typeof submitted === 'string' ? submitted : '').trim();
  if (!code) {
    recordAuthAudit({
      type: 'LOGIN_FAILED',
      organizationId: audit.organizationId,
      userId: user.id,
      name: audit.name,
      email: audit.email,
      role: audit.role,
      ip: audit.ip,
      userAgent: audit.userAgent,
      reason: '2FA code required',
    });
    throw new TwoFactorRequiredError();
  }

  let ok = user.twoFactorSecret ? verifyTotp(user.twoFactorSecret, code) : false;
  if (!ok) {
    // Fall back to a recovery code: match an unused hash, then consume it
    // atomically (the usedAt:null guard makes it single-use under races).
    const codeHash = hashRecoveryCode(code);
    const match = await tenantDb.twoFactorRecoveryCode.findFirst({
      where: { userId: user.id, codeHash, usedAt: null },
      select: { id: true },
    });
    if (match) {
      const res = await tenantDb.twoFactorRecoveryCode.updateMany({
        where: { id: match.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      ok = res.count === 1;
    }
  }

  if (!ok) {
    recordAuthAudit({
      type: 'LOGIN_FAILED',
      organizationId: audit.organizationId,
      userId: user.id,
      name: audit.name,
      email: audit.email,
      role: audit.role,
      ip: audit.ip,
      userAgent: audit.userAgent,
      reason: 'Invalid 2FA code',
    });
    throw new TwoFactorInvalidError();
  }
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    Credentials({
      name: 'credentials',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
        totp: { label: 'Authentication code', type: 'text' },
      },
      async authorize(credentials, request) {
        // Best-effort request context for the audit trail.
        const headers = request?.headers ?? null;
        const ip = ipFromHeaders(headers);
        const userAgent = headers?.get('user-agent') ?? null;

        const parsed = loginSchema.safeParse(credentials);
        if (!parsed.success) {
          recordAuthAudit({
            type: 'LOGIN_FAILED',
            email: typeof credentials?.email === 'string' ? credentials.email : null,
            ip,
            userAgent,
            reason: 'Malformed credentials',
          });
          return null;
        }

        const { email, password } = parsed.data;

        // REST-04: throttle login attempts BEFORE the bcrypt compare — per IP
        // (broad) and per account — so an unthrottled flood can neither brute-
        // force a password nor burn CPU on prefix-matching bcrypt compares.
        const ipRateLimitKey = tenantLoginIpKey(ip);
        const ipGate = await rateLimit(
          ipRateLimitKey,
          TENANT_LOGIN_IP_LIMIT,
          TENANT_LOGIN_WINDOW_MS
        );
        if (!ipGate.ok) {
          recordAuthAudit({
            type: 'LOGIN_FAILED',
            email,
            ip,
            userAgent,
            reason: 'Rate limited',
          });
          throw new RateLimitedError();
        }

        const organization = await resolveOrganizationForRequest(request);

        // DEV-640: the account budget belongs to the account this host can sign
        // in to — the address within THIS organization — not to the bare email.
        // A bare-email bucket was shared with every other tenant and with the
        // shared-host login, so failures anywhere locked the user out here.
        const accountRateLimitKey = tenantLoginAccountKey(organization?.id, email);
        const acctGate = await rateLimit(
          accountRateLimitKey,
          TENANT_LOGIN_ACCOUNT_LIMIT,
          TENANT_LOGIN_WINDOW_MS
        );
        if (!acctGate.ok) {
          recordAuthAudit({
            type: 'LOGIN_FAILED',
            organizationId: organization?.id ?? null,
            email,
            ip,
            userAgent,
            reason: 'Rate limited',
          });
          throw new RateLimitedError();
        }

        if (!organization) {
          await compare(password, DUMMY_PASSWORD_HASH);
          recordAuthAudit({
            type: 'LOGIN_FAILED',
            email,
            ip,
            userAgent,
            reason: 'Unknown workspace host',
          });
          return null;
        }
        if (organization.isDemo) {
          await compare(password, DUMMY_PASSWORD_HASH);
          recordAuthAudit({
            type: 'LOGIN_FAILED',
            organizationId: organization.id,
            email,
            ip,
            userAgent,
            reason: 'Demo workspace requires demo access',
          });
          return null;
        }

        return withTenantDb(organization.id, async (tenantDb) => {
          const user = await tenantDb.user.findFirst({
            where: { email, organizationId: organization.id },
            select: {
              id: true,
              organizationId: true,
              name: true,
              email: true,
              password: true,
              role: true,
              department: true,
              title: true,
              avatar: true,
              status: true,
              tokenVersion: true,
              mustChangePassword: true,
              twoFactorEnabledAt: true,
              twoFactorSecret: true,
            },
          });

          // Always perform a bcrypt comparison — against a dummy hash when the
          // account is absent — so timing does not reveal account existence.
          const isValid = await compare(password, user?.password ?? DUMMY_PASSWORD_HASH);

          // Uniform null result for "no such user" and "wrong password" — the two
          // cases an attacker who doesn't know the password could probe. Crucially,
          // a WRONG password against a deactivated account also lands here, so the
          // "suspended" signal below can never be used to enumerate accounts.
          if (!user || user.organizationId !== organization.id || !isValid) {
            // The client sees a uniform null, but the admin-only audit log records
            // the precise reason (it never leaks back to the would-be attacker).
            const reason = !user ? 'No such account' : 'Incorrect password';
            recordAuthAudit({
              type: 'LOGIN_FAILED',
              organizationId: organization.id,
              userId: user?.id ?? null,
              name: user?.name ?? null,
              email,
              role: user?.role ?? null,
              ip,
              userAgent,
              reason,
            });
            return null;
          }

          const enforcedConnection = await tenantDb.organizationIdentityConnection.findFirst({
            where: { status: 'ACTIVE', enforceSso: true },
            select: { id: true },
          });
          if (enforcedConnection) {
            recordAuthAudit({
              type: 'LOGIN_FAILED',
              organizationId: organization.id,
              userId: user.id,
              name: user.name,
              email,
              role: user.role,
              ip,
              userAgent,
              reason: 'Password sign-in disabled by SSO enforcement',
            });
            throw new SsoRequiredError();
          }

          // Correct password, but the account is not permitted to sign in
          // (INACTIVE/INVITED). Only now — after the password is proven correct — do
          // we reveal the suspended state, via a distinguishable error code that the
          // login form turns into an actionable message.
          if (!SIGNIN_ALLOWED_STATUSES.has(user.status)) {
            recordAuthAudit({
              type: 'LOGIN_FAILED',
              organizationId: organization.id,
              userId: user.id,
              name: user.name,
              email,
              role: user.role,
              ip,
              userAgent,
              reason: `Account is ${user.status}`,
            });
            throw new SuspendedError();
          }

          if (!isTenantLifecycleAccessible(organization.status)) {
            recordAuthAudit({
              type: 'LOGIN_FAILED',
              organizationId: organization.id,
              userId: user.id,
              name: user.name,
              email,
              role: user.role,
              ip,
              userAgent,
              reason: `Organization is ${organization.status}`,
            });
            throw new OrganizationSuspendedError();
          }

          await assertSecondFactor(tenantDb, user, parsed.data.totp, {
            organizationId: organization.id,
            email,
            name: user.name,
            role: user.role,
            ip,
            userAgent,
          });

          // Successful authentication must not consume the failure budget.
          // Otherwise normal serial workflows lock out the same authorized user
          // — the same reasoning, and the same remedy, as the control-plane
          // transport in src/lib/platform/auth.ts.
          //
          // Cleared only HERE, once both the password and the second factor are
          // proven. Clearing on a correct password alone would hand an attacker
          // who already holds that password an unlimited budget for grinding
          // TOTP codes. Every failing path above returns or throws before this
          // line, so a failure still consumes its unit and the limits are
          // unchanged.
          await clearRateLimit(ipRateLimitKey);
          await clearRateLimit(accountRateLimitKey);

          // Update last active
          await tenantDb.user.update({
            where: { id: user.id },
            data: { lastActiveAt: new Date() },
          });

          recordAuthAudit({
            type: 'LOGIN',
            organizationId: organization.id,
            userId: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            ip,
            userAgent,
          });

          return {
            id: user.id,
            organizationId: user.organizationId,
            organizationSlug: organization.slug,
            organizationStatus: organization.status,
            name: user.name,
            email: user.email,
            role: user.role,
            department: user.department,
            title: user.title,
            image: user.avatar,
            status: user.status,
            tokenVersion: user.tokenVersion,
            mustChangePassword: user.mustChangePassword === true,
            // Issued only after this route verifies password and any second factor.
            passwordAuthenticatedAt: Date.now(),
          };
        });
      },
    }),
    /**
     * D9 — the final step of a shared-host login.
     *
     * Mirrors the `enterprise` provider: a one-use server-side handle is
     * exchanged for a normal Auth.js JWT carrying `organizationId`. No new
     * session machinery, no second cookie, no change to how a session is read.
     *
     * The submitted organization id is not authority: it is only accepted if it
     * is a member of the candidate set the server itself computed when the
     * password was proven, and only on the host the intent was minted on.
     */
    Credentials({
      id: 'login-intent',
      name: 'Workspace selection',
      credentials: {
        organizationId: { label: 'Workspace', type: 'text' },
        totp: { label: 'Authentication code', type: 'text' },
      },
      async authorize(credentials, request) {
        const host = requestHost(request);
        if (!isSharedHost(host)) return null;

        const ip = ipFromHeaders(request.headers);
        const userAgent = request.headers.get('user-agent');

        const organizationId =
          typeof credentials?.organizationId === 'string' ? credentials.organizationId : '';
        if (!organizationId) return null;

        // D18: selection is rate limited independently of the credential check,
        // so a valid intent cannot be used to grind organization ids.
        const selectionGate = await rateLimit(
          loginSelectRateLimitKey(ip),
          LOGIN_SELECT_RATE_LIMIT,
          LOGIN_SELECT_RATE_WINDOW_MS
        );
        if (!selectionGate.ok) return null;
        // The window this selection was charged in, by the store's clock, so a
        // refund can never reach a later window.
        const selectionSpentAt = selectionGate.windowStartedAt ?? new Date();

        const rawIntent = parseCookie(request.headers.get('cookie'), LOGIN_INTENT_COOKIE);
        const intent = await peekLoginIntent(rawIntent, host);
        if (!intent) return null;

        const candidate = intent.candidates.find(
          (entry) => entry.organizationId === organizationId
        );
        if (!candidate) {
          recordAuthAudit({
            type: 'LOGIN_FAILED',
            email: intent.email,
            ip,
            userAgent,
            reason: 'Workspace selection outside the verified candidate set',
          });
          return null;
        }

        const organization = await resolveOrganizationById(organizationId);
        if (!organization || !isTenantLifecycleAccessible(organization.status)) return null;
        const demoSeat = organization.isDemo
          ? demoSeatFromOrganizationId(organization.id, getDemoSeatCount())
          : null;
        const demoPersona = demoSeat
          ? demoPersonaForUser(demoSeat, { id: candidate.userId, email: intent.email })
          : null;
        // A demo intent must never become an ordinary tenant login after a state change.
        if (candidate.demoAccessExpiresAt !== undefined && !organization.isDemo) return null;
        if (
          organization.isDemo &&
          (!isDemoEnabled() ||
            !isCanonicalDemoOrganization(organization, getDemoSeatCount()) ||
            !demoPersona ||
            !liveDemoAccessExpiry(candidate.demoAccessExpiresAt))
        ) {
          return null;
        }

        return withTenantDb(organization.id, async (tenantDb) => {
          const user = await tenantDb.user.findUnique({
            where: { id: candidate.userId },
            select: {
              id: true,
              organizationId: true,
              name: true,
              email: true,
              role: true,
              department: true,
              title: true,
              avatar: true,
              status: true,
              tokenVersion: true,
              mustChangePassword: true,
              password: true,
              organizationRole: { select: { key: true } },
              twoFactorEnabledAt: true,
              twoFactorSecret: true,
            },
          });
          // Re-check everything the intent asserted. The intent is a handle to a
          // decision, not a substitute for the state it was based on: the account
          // may have been deactivated, or SSO enforced, in the five minutes since.
          if (!user || user.email !== intent.email) return null;
          if (organization.isDemo) {
            if (
              !demoPersona ||
              user.organizationId !== organization.id ||
              user.password !== null ||
              user.status !== 'ACTIVE' ||
              user.role !== demoPersonaUserRole(demoPersona) ||
              user.organizationRole?.key !== DEMO_PERSONAS[demoPersona].roleKey
            )
              return null;
            const profiles = await tenantDb.restaurantStaffProfile.findMany({
              where: { userId: user.id, status: 'ACTIVE', primaryBranch: { active: true } },
              select: { id: true },
              take: 2,
            });
            if (profiles.length !== 1) return null;
          }
          if (!SIGNIN_ALLOWED_STATUSES.has(user.status)) throw new SuspendedError();

          const enforcedConnection = await tenantDb.organizationIdentityConnection.findFirst({
            where: { status: 'ACTIVE', enforceSso: true },
            select: { id: true },
          });
          if (enforcedConnection) throw new SsoRequiredError();

          // IMP-AUTH-02: the second factor belongs to a user, and the user is only
          // known once a workspace is chosen — so it is enforced here. The intent
          // is consumed AFTER the code verifies, so a mistyped code does not force
          // the password to be entered again.
          await assertSecondFactor(tenantDb, user, credentials?.totp, {
            organizationId: organization.id,
            email: user.email,
            name: user.name,
            role: user.role,
            ip,
            userAgent,
          });

          const consumed = await consumeLoginIntent(rawIntent, host, organization.id);
          if (!consumed) return null;
          // The shared-host password route created this server-owned intent.
          // Preserve password-entry time; selecting a workspace cannot refresh it.
          const passwordIntent = organization.isDemo
            ? null
            : await withPlatformDb((db) =>
                db.pendingLoginIntent.findUnique({
                  where: { id: consumed.id },
                  select: { createdAt: true, ip: true },
                })
              );

          // WHA-1570: the shared-host credential check (/api/login) spends the
          // same `login:ip` / `login:acct` budgets as the per-host provider above,
          // so a fully verified shared-host sign-in clears them the same way.
          // Cleared HERE and not in /api/login: that route proves only the
          // password, and refunding it there would let whoever holds the password
          // mint intents without limit and grind second-factor codes through them.
          // `intent.email` is the same normalized address /api/login keyed on.
          await clearRateLimit(`login:ip:${ip ?? 'unknown'}`);
          await clearRateLimit(`login:acct:${intent.email}`);
          // DEV-932: the per-address intent and selection budgets are shared by
          // everyone behind one connection, so they are NOT cleared — that would
          // let anyone with one working account wipe the address's failures. This
          // verified sign-in refunds only the one unit it spent in each, so 30
          // staff can sign in from one address while failed guesses from it keep
          // counting towards the same 20. The unit was spent at the address the
          // intent was minted from, so only that address gets it back, and only
          // while the window it was spent in (the one open when the intent row
          // was written) is still the current one.
          if (passwordIntent && passwordIntent.ip === (ip ?? null)) {
            await refundRateLimit(
              loginIntentRateLimitKey(ip),
              LOGIN_INTENT_RATE_WINDOW_MS,
              passwordIntent.createdAt
            );
          }
          await refundRateLimit(
            loginSelectRateLimitKey(ip),
            LOGIN_SELECT_RATE_WINDOW_MS,
            selectionSpentAt
          );

          await tenantDb.user.update({
            where: { id: user.id },
            data: { lastActiveAt: new Date() },
          });

          recordAuthAudit({
            type: 'LOGIN',
            organizationId: organization.id,
            userId: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            ip,
            userAgent,
            reason: 'Shared host workspace selection',
          });

          return {
            id: user.id,
            organizationId: user.organizationId,
            organizationSlug: organization.slug,
            organizationStatus: organization.status,
            name: user.name,
            email: user.email,
            role: user.role,
            department: user.department,
            title: user.title,
            image: user.avatar,
            status: user.status,
            tokenVersion: user.tokenVersion,
            mustChangePassword: user.mustChangePassword === true,
            passwordAuthenticatedAt: passwordIntent?.createdAt.getTime(),
            demoAccessExpiresAt: organization.isDemo ? candidate.demoAccessExpiresAt : undefined,
          };
        });
      },
    }),
    Credentials({
      id: 'enterprise',
      name: 'Enterprise SSO',
      credentials: {},
      async authorize(_credentials, request) {
        const rawTicket = parseCookie(request.headers.get('cookie'), SSO_TICKET_COOKIE);
        if (!rawTicket || rawTicket.length < 32 || rawTicket.length > 128) return null;
        const organization = await resolveOrganizationForRequest(request);
        if (
          !organization ||
          organization.isDemo ||
          !isTenantLifecycleAccessible(organization.status)
        ) {
          return null;
        }
        return withTenantDb(organization.id, async (tenantDb) => {
          const ticket = await tenantDb.tenantSsoTicket.findFirst({
            where: {
              tokenHash: createHash('sha256').update(rawTicket).digest('hex'),
              usedAt: null,
              expiresAt: { gt: new Date() },
            },
            include: { user: true },
          });
          if (!ticket || !SIGNIN_ALLOWED_STATUSES.has(ticket.user.status)) return null;
          const consumed = await tenantDb.tenantSsoTicket.updateMany({
            where: { id: ticket.id, usedAt: null },
            data: { usedAt: new Date() },
          });
          if (consumed.count !== 1) return null;
          await tenantDb.user.update({
            where: { id: ticket.user.id },
            data: { lastActiveAt: new Date() },
          });
          recordAuthAudit({
            type: 'LOGIN',
            organizationId: organization.id,
            userId: ticket.user.id,
            name: ticket.user.name,
            email: ticket.user.email,
            role: ticket.user.role,
            ip: ipFromHeaders(request.headers),
            userAgent: request.headers.get('user-agent'),
            reason: 'Enterprise SSO',
          });
          return {
            id: ticket.user.id,
            organizationId: ticket.user.organizationId,
            organizationSlug: organization.slug,
            organizationStatus: organization.status,
            name: ticket.user.name,
            email: ticket.user.email,
            role: ticket.user.role,
            department: ticket.user.department,
            title: ticket.user.title,
            image: ticket.user.avatar,
            status: ticket.user.status,
            tokenVersion: ticket.user.tokenVersion,
          };
        });
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      // Sign-in: the account was just verified sign-in-eligible in authorize().
      // Carry the REAL status (ACTIVE or ON_LEAVE) — not a hardcoded 'ACTIVE' —
      // so on-leave staff are gated truthfully from the first request.
      if (user) {
        token.id = user.id;
        token.organizationId = (user as Record<string, unknown>).organizationId as string;
        token.organizationSlug = (user as Record<string, unknown>).organizationSlug as string;
        token.organizationStatus = (user as Record<string, unknown>).organizationStatus as string;
        token.role = (user as Record<string, unknown>).role as string;
        token.department = (user as Record<string, unknown>).department as string;
        token.title = (user as Record<string, unknown>).title as string;
        token.status = ((user as Record<string, unknown>).status as string) ?? 'ACTIVE';
        // AUTH-01: snapshot the session-revocation counter at sign-in.
        token.tokenVersion = ((user as Record<string, unknown>).tokenVersion as number) ?? 0;
        token.mustChangePassword = (user as Record<string, unknown>).mustChangePassword === true;
        token.demoAccessExpiresAt =
          liveDemoAccessExpiry((user as Record<string, unknown>).demoAccessExpiresAt) ?? undefined;
        // #16: session validity is its own claim. `status` now only ever holds a
        // real UserStatus, so a revoked session can never be misreported as a
        // deactivated account (and vice versa).
        token.sessionRevoked = false;
        token.sessionInvalidReason = null;
        // Never infer password entry from session refresh or non-password sign-in.
        token.passwordAuthenticatedAt = user.passwordAuthenticatedAt;
        token.signedInAt = Date.now();
        // DEV-961: set only here, at a real sign-in, and never backfilled, so it can prove a
        // fresh sign-in where no password exists to re-enter (single sign-on).
        token.signInVerifiedAt = token.signedInAt;
        token.lastValidatedAt = Date.now();
        // DEV-961: decide at sign-in whether this member must set up an approval
        // authenticator before the account works. Fails closed to the set-up screen.
        try {
          const gate = await withTenantDb(token.organizationId as string, async (tenantDb) => {
            const approver = await approvalApproverOf(
              tenantDb,
              token.organizationId as string,
              token.id as string
            );
            const row = approver
              ? await tenantDb.user.findUnique({
                  where: { id: token.id as string },
                  select: APPROVAL_AUTHENTICATOR_GATE_SELECT,
                })
              : null;
            return {
              approver,
              setupRequired: approvalAuthenticatorSetupRequiredOf(approver, row ?? {}),
            };
          });
          token.approvalApprover = gate?.approver ?? true;
          token.approvalAuthenticatorSetupRequired = gate?.setupRequired ?? true;
        } catch {
          token.approvalApprover = true;
          token.approvalAuthenticatorSetupRequired = true;
        }
        return token;
      }

      // Subsequent requests: periodically re-read role/status from the DB so
      // deactivation and role changes take effect within REVALIDATE_AFTER_MS
      // rather than after the full token lifetime — stateless JWTs are otherwise
      // unrevocable.
      //
      // FAIL CLOSED on database errors (#16). The previous comment here claimed
      // this path failed OPEN while the code below failed closed; the closed
      // behaviour is the intended one and is now the documented contract.
      // Rationale: an unverifiable session is not an authorized session, and the
      // application cannot serve tenant data without the same database anyway,
      // so failing open buys no availability — only an unrevocable window.
      // Recovery is a fresh sign-in, or the next successful revalidation once
      // REVALIDATE_AFTER_MS has elapsed.
      if (
        token.demoAccessExpiresAt !== undefined &&
        !liveDemoAccessExpiry(token.demoAccessExpiresAt)
      ) {
        token.sessionRevoked = true;
        token.sessionInvalidReason = 'DEMO_ACCESS_EXPIRED';
        return token;
      }

      // #1252: absolute lifetime. Tokens issued before this claim existed start
      // their clock at the first read (or their password sign-in, if recorded),
      // so they too end within SESSION_MAX_AGE_SECONDS. Permanent: it returns
      // before the revalidation below could clear the claim.
      if (!(typeof token.signedInAt === 'number' && Number.isFinite(token.signedInAt))) {
        token.signedInAt =
          typeof token.passwordAuthenticatedAt === 'number' &&
          Number.isFinite(token.passwordAuthenticatedAt)
            ? token.passwordAuthenticatedAt
            : Date.now();
      }
      if (Date.now() - token.signedInAt >= SESSION_MAX_AGE_SECONDS * 1000) {
        token.sessionRevoked = true;
        token.sessionInvalidReason = 'EXPIRED';
        return token;
      }

      const lastValidated = typeof token.lastValidatedAt === 'number' ? token.lastValidatedAt : 0;
      const stale = Date.now() - lastValidated > REVALIDATE_AFTER_MS;
      if (token.id && token.organizationId && !stale && !token.sessionRevoked) {
        // #1252: between full revalidations, still check the revocation counter
        // on every read, so a token copied before sign-out (or "sign out
        // everywhere", a password change, a lay-off) stops working at once
        // rather than up to REVALIDATE_AFTER_MS later. Claims are left untouched
        // on success, so the session cookie is not re-issued for this check.
        try {
          // DEV-961: for an approver the same read carries the live set-up gate, so
          // enrolling (or a reset, or the owner's switch) takes effect on the next request.
          const approver = token.approvalApprover === true;
          const current = await withTenantDb(token.organizationId as string, (tenantDb) =>
            tenantDb.user.findUnique({
              where: { id: token.id as string },
              select: approver
                ? { tokenVersion: true, ...APPROVAL_AUTHENTICATOR_GATE_SELECT }
                : { tokenVersion: true },
            })
          );
          if (!current) {
            token.sessionRevoked = true;
            token.sessionInvalidReason = 'DELETED';
          } else if (current.tokenVersion !== ((token.tokenVersion as number) ?? 0)) {
            token.sessionRevoked = true;
            token.sessionInvalidReason = 'REVOKED';
          } else if (approver) {
            const setupRequired = approvalAuthenticatorSetupRequiredOf(
              true,
              current as Parameters<typeof approvalAuthenticatorSetupRequiredOf>[1]
            );
            if (token.approvalAuthenticatorSetupRequired !== setupRequired)
              token.approvalAuthenticatorSetupRequired = setupRequired;
          }
        } catch {
          // Fail closed, as below. lastValidatedAt is left alone so the next
          // full revalidation can clear a transient failure.
          token.sessionRevoked = true;
          token.sessionInvalidReason = 'REVALIDATION_FAILED';
        }
      } else if (token.id && token.organizationId && stale) {
        try {
          const fresh = await withTenantDb(token.organizationId as string, async (tenantDb) => {
            const row = await tenantDb.user.findUnique({
              where: { id: token.id as string },
              select: {
                role: true,
                status: true,
                department: true,
                title: true,
                tokenVersion: true,
                mustChangePassword: true,
                organization: {
                  select: {
                    slug: true,
                    status: true,
                    isDemo: true,
                    requireApprovalAuthenticator: true,
                  },
                },
                approvalAuthenticators: APPROVAL_AUTHENTICATOR_GATE_SELECT.approvalAuthenticators,
              },
            });
            // DEV-961: re-derive the approver right with the role.
            return row
              ? {
                  ...row,
                  approvalApprover: await approvalApproverOf(
                    tenantDb,
                    token.organizationId as string,
                    token.id as string
                  ),
                }
              : row;
          });
          if (!fresh) {
            token.sessionRevoked = true;
            token.sessionInvalidReason = 'DELETED';
          } else if (
            fresh.organization.isDemo &&
            !liveDemoAccessExpiry(token.demoAccessExpiresAt)
          ) {
            token.sessionRevoked = true;
            token.sessionInvalidReason = 'DEMO_ACCESS_EXPIRED';
          } else if (fresh.tokenVersion !== ((token.tokenVersion as number) ?? 0)) {
            // AUTH-01 / IMP-AUTH-03: the counter was bumped (password change,
            // admin reset, lay-off, or "sign out everywhere"), so every token
            // issued before it is stale. This is permanent for this token: the
            // snapshot never catches up, so the claim can never clear itself.
            token.sessionRevoked = true;
            token.sessionInvalidReason = 'REVOKED';
          } else {
            token.role = fresh.role;
            token.mustChangePassword = fresh.mustChangePassword === true;
            token.approvalApprover = fresh.approvalApprover;
            token.approvalAuthenticatorSetupRequired = approvalAuthenticatorSetupRequiredOf(
              fresh.approvalApprover,
              fresh
            );
            token.status = fresh.status;
            token.department = fresh.department;
            token.title = fresh.title;
            token.organizationSlug = fresh.organization.slug;
            token.organizationStatus = fresh.organization.status;
            if (!isTenantLifecycleAccessible(fresh.organization.status)) {
              token.sessionRevoked = true;
              token.sessionInvalidReason = 'ORGANIZATION_SUSPENDED';
            } else {
              // Recoverable conditions (a resumed organization, a database blip)
              // clear once the state is re-read successfully.
              token.sessionRevoked = false;
              token.sessionInvalidReason = null;
            }
          }
          token.lastValidatedAt = Date.now();
        } catch {
          token.sessionRevoked = true;
          token.sessionInvalidReason = 'REVALIDATION_FAILED';
          token.lastValidatedAt = Date.now();
        }
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = token.id as string;
        session.user.organizationId = token.organizationId as string;
        session.user.organizationSlug = token.organizationSlug as string;
        session.user.organizationStatus = token.organizationStatus as string;
        session.user.role = token.role as string;
        session.user.department = token.department as string;
        session.user.title = token.title as string;
        session.user.status = token.status as string;
        session.user.mustChangePassword = token.mustChangePassword === true;
        session.user.approvalApprover = token.approvalApprover === true;
        session.user.approvalAuthenticatorSetupRequired =
          token.approvalAuthenticatorSetupRequired === true;
        // #16: every consumer of the session must be able to see that the
        // session itself was invalidated, independently of account status.
        session.user.sessionRevoked = Boolean(token.sessionRevoked);
        session.user.passwordAuthenticatedAt =
          !token.sessionRevoked &&
          typeof token.passwordAuthenticatedAt === 'number' &&
          Number.isFinite(token.passwordAuthenticatedAt)
            ? token.passwordAuthenticatedAt
            : undefined;
        // DEV-961: when this session signed in (server-issued), so a member with no password
        // (single sign-on) can prove a fresh sign-in when setting up an approval authenticator.
        session.user.signedInAt =
          !token.sessionRevoked &&
          typeof token.signInVerifiedAt === 'number' &&
          Number.isFinite(token.signInVerifiedAt)
            ? token.signInVerifiedAt
            : undefined;
        session.user.sessionInvalidReason =
          (token.sessionInvalidReason as SessionInvalidReason | null) ?? null;
        session.user.demoAccessExpiresAt =
          liveDemoAccessExpiry(token.demoAccessExpiresAt) ?? undefined;
      }
      return session;
    },
  },
  events: {
    // Record sign-outs in the audit trail. Under the JWT strategy the payload
    // carries the (decoded) token with our custom `id`/`role` claims.
    async signOut(message) {
      const token =
        'token' in message && message.token ? (message.token as Record<string, unknown>) : null;
      if (token?.id) {
        recordAuthAudit({
          type: 'LOGOUT',
          organizationId:
            typeof token.organizationId === 'string' ? token.organizationId : undefined,
          userId: token.id as string,
          role: typeof token.role === 'string' ? token.role : null,
        });
        // #1252: clearing the cookie alone leaves a copied token valid. Bump the
        // revocation counter so the next read rejects every token issued
        // before this sign-out. Guarded on the
        // token's own snapshot so an already-revoked token cannot end a newer
        // session. Auth.js still clears the cookie if this write throws.
        if (typeof token.organizationId === 'string') {
          const userId = token.id as string;
          const tokenVersion = typeof token.tokenVersion === 'number' ? token.tokenVersion : 0;
          await withTenantDb(token.organizationId, (tenantDb) =>
            tenantDb.user.updateMany({
              where: { id: userId, tokenVersion },
              data: { tokenVersion: { increment: 1 } },
            })
          );
        }
      }
    },
  },
  pages: {
    signIn: '/login',
  },
  session: {
    strategy: 'jwt',
    // Shorter lifetime bounds how long a stolen token is useful. Revocation is
    // checked on every read, and SESSION_MAX_AGE_SECONDS caps the session from
    // sign-in even though this expiry slides.
    maxAge: SESSION_MAX_AGE_SECONDS,
    // Auth.js ignores this for JWT sessions; the session route enforces it via
    // withoutRedundantSessionCookie so unchanged cookies are not re-issued.
    updateAge: SESSION_UPDATE_AGE_SECONDS,
  },
  secret: process.env.AUTH_SECRET,
});
