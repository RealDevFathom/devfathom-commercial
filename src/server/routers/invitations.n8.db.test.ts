/** @vitest-environment node */
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INVITATION_GENERIC_MESSAGE } from '@/lib/auth/anonymous-access';
import { hashInviteToken } from '@/lib/invite-token';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import {
  createTenantDb,
  withPlatformDb,
  withTenantDb,
  type ScopedDb,
} from '@/lib/tenancy/scoped-db';
import { router, type TRPCContext } from '../trpc';
import { organizationAdminRouter } from './organization-admin';
import { teamRouter } from './team';
import { PATCH } from '@/app/api/scim/v2/Users/[id]/route';
import { invitationsRouter } from './invitations';

const mails = vi.hoisted(() => [] as Array<{ to: { email: string }; text: string }>);
vi.mock('@/lib/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email')>()),
  appUrl: () => 'https://example.test',
  sendEmail: vi.fn(async (mail: (typeof mails)[number]) => {
    mails.push(mail);
  }),
}));
// The fixture has a SCIM entitlement; authorization and writes use the real database.
vi.mock('@/lib/entitlements', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements')>();
  return {
    ...actual,
    hasModule: (...args: Parameters<typeof actual.hasModule>) =>
      args[1] === 'scim' || actual.hasModule(...args),
  };
});
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const app = router({ team: teamRouter, organizationAdmin: organizationAdminRouter });
const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

describe.skipIf(!databaseUrl)('N8 invitation acceptance', () => {
  let organizationId: string;
  let token: string;
  let retainAuditFixture: boolean;
  const issuer = () => `${organizationId}_issuer`;
  const invitee = () => `${organizationId}_invitee`;

  beforeEach(async ({ onTestFinished }) => {
    // Exercise host resolution even when the test runner has no deployment domain.
    vi.stubEnv('PLATFORM_BASE_DOMAIN', 'localhost');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      const { rows } = await client.query(
        'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
      );
      expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    } finally {
      await client.end();
    }
    organizationId = randomUUID();
    token = randomUUID();
    retainAuditFixture = false;
    mails.length = 0;
    await withPlatformDb((db) =>
      db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'N8 workspace',
          displayName: 'N8 workspace',
          vertical: 'AGENCY',
          departments: { create: { key: 'OPERATIONS', name: 'Operations' } },
        },
      })
    );
    await withTenantDb(organizationId, async (db) => {
      for (const [id, role, status] of [
        ['issuer', 'ADMIN', 'ACTIVE'],
        ['invitee', 'EMPLOYEE', 'INVITED'],
      ] as const) {
        await db.user.create({
          data: {
            id: `${organizationId}_${id}`,
            email: `${id}@example.test`,
            name: id,
            title: 'Operations',
            department: 'OPERATIONS',
            role,
            status,
          },
        });
      }
      await db.invitation.create({
        data: {
          userId: `${organizationId}_invitee`,
          email: 'invitee@example.test',
          tokenHash: hashInviteToken(token),
          invitedById: `${organizationId}_issuer`,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
    });
  });

  afterEach(async () => {
    // SCIM audit rows are retention-locked on the disposable test database.
    if (retainAuditFixture) return;
    await withPlatformDb((db) => db.organization.deleteMany({ where: { id: organizationId } }));
  });

  function caller(support = false, db = createTenantDb(organizationId)) {
    return invitationsRouter.createCaller({
      // Fail before any lookup if support gets past the middleware.
      db: support
        ? {
            invitation: {
              findUnique: () => {
                throw new Error('support reached the invitation lookup');
              },
            },
          }
        : db,
      session: null,
      support: support
        ? { supportSessionId: 'synthetic-session', platformUserId: 'synthetic-operator' }
        : null,
      audit: { detail: {} },
      requestMeta: { ip: null, userAgent: null },
    } as unknown as TRPCContext);
  }

  function admin(db: ScopedDb) {
    return app.createCaller({
      db,
      organization: { id: organizationId, isDemo: false },
      entitlements: {
        organizationId,
        vertical: 'AGENCY',
        enabledModules: ['hr', 'admin'],
        modules: [],
        activeSeats: 2,
        seatLimit: 10,
      },
      session: {
        expires: 'later',
        user: {
          id: issuer(),
          organizationId,
          role: 'ADMIN',
          status: 'ACTIVE',
          department: 'OPERATIONS',
        },
      },
      audit: { detail: {} },
      requestMeta: { ip: null, userAgent: null },
    } as unknown as TRPCContext);
  }

  async function deny(capability: string) {
    await withTenantDb(organizationId, (db) =>
      db.userPermissionOverride.create({
        data: { userId: issuer(), capability, effect: 'DENY', reason: 'Synthetic restriction' },
      })
    );
  }

  // Guard the write seam while still exercising the actual router and tenant-scoped reads.
  function guardWrites(db: ScopedDb): ScopedDb {
    const guard = () => {
      throw new Error('reached a protected write');
    };
    return new Proxy(db, {
      get(target, property, receiver) {
        if (property === '$transaction') {
          return (run: (tx: ScopedDb) => Promise<unknown>) =>
            target.$transaction((tx) => run(guardWrites(tx as ScopedDb)));
        }
        if (property === 'user')
          return {
            findFirst: target.user.findFirst,
            findUnique: target.user.findUnique,
            count: target.user.count,
            create: guard,
            update: guard,
            updateMany: guard,
          };
        if (property === 'invitation')
          return {
            findUnique: target.invitation.findUnique,
            create: guard,
            updateMany: guard,
            upsert: guard,
          };
        return Reflect.get(target, property, receiver);
      },
    });
  }

  const input = () => ({ token, password: 'Synthetic-test-passphrase-12', phone: '+15550123' });

  const memberEdit = (status: 'INACTIVE' | 'INVITED') => ({
    id: invitee(),
    status,
    role: 'EMPLOYEE' as const,
    organizationRoleId: null,
    title: 'Operations',
    department: 'OPERATIONS',
  });

  it('keeps the withdrawn link expired after restoring INVITED and accepts a fresh issue', async () => {
    const db = createTenantDb(organizationId, issuer());
    const { organizationAdmin, team } = admin(db);
    await organizationAdmin.updateMember(memberEdit('INACTIVE'));
    const withdrawn = await db.invitation.findUniqueOrThrow({
      where: { userId: invitee() },
      select: { expiresAt: true, acceptedAt: true },
    });
    expect(withdrawn.acceptedAt).toBeNull();
    expect(withdrawn.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());

    await organizationAdmin.updateMember(memberEdit('INVITED'));
    const invalid = { code: 'NOT_FOUND', message: INVITATION_GENERIC_MESSAGE };
    await expect(caller().get({ token })).rejects.toMatchObject(invalid);
    await expect(caller().accept(input())).rejects.toMatchObject(invalid);

    const fresh = await team.inviteMember({
      name: 'Invitee',
      email: 'invitee@example.test',
      role: 'EMPLOYEE',
      title: 'Operations',
      department: 'OPERATIONS',
    });
    expect(fresh.id).toBe(invitee());
    const freshToken = new URL(fresh.inviteUrl).pathname.split('/').pop()!;
    await expect(caller().accept({ ...input(), token: freshToken })).resolves.toEqual({
      email: 'invitee@example.test',
    });
  });

  it('reissues an expired mixed-case invitation only to the canonical account', async () => {
    const db = createTenantDb(organizationId, issuer());
    const email = 'invitee@example.test';
    const legacy = await db.invitation.update({
      where: { userId: invitee() },
      data: { email: 'Invitee@EXAMPLE.test', expiresAt: new Date(0) },
      select: { id: true },
    });

    const fresh = await admin(db).team.inviteMember({
      name: 'Invitee',
      email: 'INVITEE@example.test',
      role: 'EMPLOYEE',
      title: 'Operations',
      department: 'OPERATIONS',
    });
    expect(fresh.id).toBe(invitee());
    const emailedToken = mails
      .find((mail) => mail.to.email === email)
      ?.text.match(/\/invite\/([A-Za-z0-9_-]+)/)?.[1];
    expect(emailedToken).toBeDefined();
    expect(emailedToken).toBe(new URL(fresh.inviteUrl).pathname.split('/').pop());
    await expect(caller().accept(input())).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: INVITATION_GENERIC_MESSAGE,
    });
    await expect(caller().accept({ ...input(), token: emailedToken! })).resolves.toEqual({ email });
    expect(
      await db.invitation.findUniqueOrThrow({
        where: { id: legacy.id },
        select: {
          email: true,
          acceptedAt: true,
          user: { select: { id: true, organizationId: true, email: true, status: true } },
        },
      })
    ).toEqual({
      email,
      acceptedAt: expect.any(Date),
      user: { id: invitee(), organizationId, email, status: 'ACTIVE' },
    });
  });

  it('rolls back both the withdrawal and the status change on transaction failure', async () => {
    await expect(
      withTenantDb(
        organizationId,
        async (tx) => {
          await admin(tx).organizationAdmin.updateMember(memberEdit('INACTIVE'));
          const invitation = await tx.invitation.findUniqueOrThrow({
            where: { userId: invitee() },
            select: { expiresAt: true },
          });
          expect(invitation.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
          throw new Error('Synthetic transaction failure');
        },
        { userId: issuer() }
      )
    ).rejects.toThrow('Synthetic transaction failure');

    await expect(caller().get({ token })).resolves.toMatchObject({ email: 'invitee@example.test' });
  });

  it('refuses support before touching the invitation or credentials', async () => {
    await expect(caller(true).accept(input())).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: SUPPORT_SESSION_REFUSED_MESSAGE,
    });
    await withTenantDb(organizationId, async (db) => {
      expect(await db.invitation.findFirst({ select: { acceptedAt: true } })).toEqual({
        acceptedAt: null,
      });
      expect(
        await db.user.findUnique({
          where: { id: `${organizationId}_invitee` },
          select: { status: true, password: true },
        })
      ).toEqual({ status: 'INVITED', password: null });
    });
  });

  it('lets an eligible invitee set their credential and consume the invitation', async () => {
    await expect(caller().accept(input())).resolves.toEqual({ email: 'invitee@example.test' });
    await withTenantDb(organizationId, async (db) => {
      expect(await db.invitation.findFirst({ select: { acceptedAt: true } })).toEqual({
        acceptedAt: expect.any(Date),
      });
      const user = await db.user.findUnique({
        where: { id: `${organizationId}_invitee` },
        select: { status: true, password: true },
      });
      expect(user).toEqual({ status: 'ACTIVE', password: expect.any(String) });
    });
  });
  it('refuses accept when the issuer has since lost the role-grant authority', async () => {
    await withTenantDb(organizationId, (db) =>
      db.user.update({
        where: { id: invitee() },
        data: { role: 'HR' },
      })
    );
    await deny('team:*');
    await expect(
      caller(false, guardWrites(createTenantDb(organizationId))).accept(input())
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it.each(['issue', 'reissue', 'reset'] as const)(
    'refuses %s when the issuer cannot grant the role',
    async (action) => {
      await deny('team:*');
      const current =
        action === 'reissue'
          ? await withTenantDb(organizationId, (db) =>
              db.user.update({
                where: { id: invitee() },
                data: { role: 'HR', status: 'ACTIVE' },
              })
            )
          : null;
      const caller = admin(guardWrites(createTenantDb(organizationId, issuer()))).team;
      const request =
        action === 'issue'
          ? caller.inviteMember({
              name: 'New staff',
              email: 'new@example.test',
              role: 'HR',
              department: 'OPERATIONS',
              title: 'People Ops',
            })
          : action === 'reissue'
            ? caller.adminUpdateMember({ id: current!.id, email: 'new@example.test' })
            : caller.adminResetPassword({ id: invitee(), newPassword: input().password });
      await expect(request).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mails).toEqual([]);
    }
  );

  it('withholds the directory on a namespace deny despite a personal view grant', async () => {
    await deny('team:*');
    await withTenantDb(organizationId, (db) =>
      db.userPermissionOverride.create({
        data: {
          userId: issuer(),
          capability: 'team:view',
          effect: 'ALLOW',
          reason: 'Synthetic grant',
        },
      })
    );
    const caller = admin(createTenantDb(organizationId, issuer())).team;
    await expect(caller.getById({ id: invitee() })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await caller.getAll()).map(({ id }) => id)).toEqual([issuer()]);
    expect((await caller.getRoster()).map(({ id }) => id)).toEqual([issuer()]);
  });

  it('accepts the exact email confirmation issued by a non-pharmacy SCIM directory', async () => {
    const scimToken = `scim_${randomBytes(32).toString('hex')}`;
    await withTenantDb(organizationId, async (db) => {
      await db.organizationScimToken.create({
        data: {
          organizationId,
          name: 'Directory',
          prefix: scimToken.slice(0, 12),
          tokenHash: hashInviteToken(scimToken),
        },
      });
      await db.user.update({ where: { id: invitee() }, data: { status: 'ACTIVE' } });
    });
    const email = 'new-address@example.test';
    retainAuditFixture = true;
    const response = await PATCH(
      new Request(`https://example.test/api/scim/v2/Users/${invitee()}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${scimToken}`, 'content-type': 'application/scim+json' },
        body: JSON.stringify({
          schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations: [{ op: 'replace', path: 'userName', value: email }],
        }),
      }),
      { params: Promise.resolve({ id: invitee() }) }
    );
    expect(response.status).toBe(200);
    const confirmation = mails
      .find((mail) => mail.to.email === email)
      ?.text.match(/\/invite\/([A-Za-z0-9_-]+)/)?.[1];
    expect(confirmation).toBeDefined();
    await expect(caller().accept({ ...input(), token: confirmation! })).resolves.toEqual({ email });
  });

  it('refuses an issuerless invite without matching issuance evidence', async () => {
    await withTenantDb(organizationId, (db) =>
      db.invitation.update({
        where: { userId: invitee() },
        data: { invitedById: null },
      })
    );
    await expect(
      caller(false, guardWrites(createTenantDb(organizationId))).accept(input())
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
