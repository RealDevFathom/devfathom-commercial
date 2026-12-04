import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

vi.mock('server-only', () => ({}));

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const suite = url ? describe : describe.skip;
const suffix = randomBytes(5).toString('hex');
const orgId = `org_portal_${suffix}`;
let tenant: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let portal: typeof import('./customer-portal');

type Fixture = { branchId: string; otherBranchId: string; customerId: string };
let fx: Fixture;

const scopeFor = (branchId: string) => ({
  organizationId: orgId,
  branchId,
  actorId: `staff_${suffix}`,
});

async function branch(db: ScopedDb, code: string) {
  return db.pharmacyBranch.create({
    data: {
      organizationId: orgId,
      code: `${code}-${suffix}`,
      name: `Portal ${code}`,
      addressLine: '1 Synthetic Road',
      city: 'Lahore',
      provinceCode: 'PB',
    },
    select: { id: true },
  });
}

/** Mints a link at the branch, sends a code through a capturing sender, signs in. */
async function signIn(branchId: string) {
  const { path } = await tenant(orgId, (db) =>
    portal.mintPortalLink(db, scopeFor(branchId), fx.customerId)
  );
  const token = path.split('/').pop()!;
  let otp = '';
  await tenant(orgId, (db) =>
    portal.startPortalSignIn(db, orgId, token, async (input) => {
      otp = input.otp;
    })
  );
  const verified = await tenant(orgId, (db) => portal.verifyPortalSignIn(db, orgId, token, otp));
  if (!verified.ok) throw new Error('sign-in failed');
  return { token, otp, sessionToken: verified.sessionToken };
}

suite('customer portal sessions (PostgreSQL, forced RLS)', () => {
  beforeAll(async () => {
    const { withTenantDb, withPlatformDb } = await import('@/lib/tenancy/scoped-db');
    tenant = withTenantDb;
    portal = await import('./customer-portal');
    const role = await tenant(orgId, (db) =>
      db.$queryRawUnsafe<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>(
        'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
      )
    );
    expect(role[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    await withPlatformDb((db) =>
      db.organization.create({
        data: {
          id: orgId,
          slug: orgId.replace(/_/g, '-'),
          legalName: 'Portal Synthetic',
          displayName: 'Portal Synthetic',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          currency: 'PKR',
        },
      })
    );
    fx = await tenant(orgId, async (db) => {
      const { seedDepartments } = await import('@/lib/test-support/departments');
      await seedDepartments(db, [orgId], ['LEADERSHIP']);
      await db.user.create({
        data: {
          id: `staff_${suffix}`,
          organizationId: orgId,
          name: 'Synthetic staff',
          email: `staff_${suffix}@portal.test`,
          role: 'ADMIN',
          department: 'LEADERSHIP',
          title: 'Pharmacy owner',
          status: 'ACTIVE',
        },
      });
      const home = await branch(db, 'home');
      const other = await branch(db, 'other');
      const patient = await db.pharmacyPatient.create({
        data: { organizationId: orgId, displayName: 'Synthetic patient', phone: '+923000000000' },
      });
      const customer = await db.pharmacyCustomer.create({
        data: { organizationId: orgId, patientId: patient.id, displayName: 'Synthetic customer' },
      });
      return { branchId: home.id, otherBranchId: other.id, customerId: customer.id };
    });
  });

  afterAll(async () => {
    const { db } = await import('@/lib/db');
    await db.$disconnect();
  });

  it('permanently revokes only the deactivated branch’s links and sessions', async () => {
    const closing = await tenant(orgId, (db) => branch(db, 'closing'));
    const { token, sessionToken } = await signIn(closing.id);
    const other = await signIn(fx.otherBranchId);
    expect(await tenant(orgId, (db) => portal.readPortalSession(db, orgId, sessionToken))).toEqual(
      expect.objectContaining({ branchId: closing.id, customerId: fx.customerId })
    );
    expect(await tenant(orgId, (db) => portal.resolvePortalLink(db, orgId, token))).not.toBeNull();

    await tenant(orgId, (db) =>
      db.pharmacyBranch.update({ where: { id: closing.id }, data: { active: false } })
    );
    expect(
      await tenant(orgId, (db) => portal.readPortalSession(db, orgId, sessionToken))
    ).toBeNull();
    expect(await tenant(orgId, (db) => portal.resolvePortalLink(db, orgId, token))).toBeNull();

    await tenant(orgId, (db) =>
      db.pharmacyBranch.update({ where: { id: closing.id }, data: { active: true } })
    );
    expect(
      await tenant(orgId, (db) => portal.readPortalSession(db, orgId, sessionToken))
    ).toBeNull();
    expect(await tenant(orgId, (db) => portal.resolvePortalLink(db, orgId, token))).toBeNull();
    const revoked = await tenant(orgId, async (db) => ({
      link: await db.pharmacyCustomerPortalLink.findUniqueOrThrow({
        where: { tokenHash: portal.hashPortalSecret(token) },
        select: { revokedAt: true },
      }),
      session: await db.pharmacyCustomerPortalSession.findUniqueOrThrow({
        where: { tokenHash: portal.hashPortalSecret(sessionToken) },
        select: { revokedAt: true },
      }),
    }));
    expect(revoked.link.revokedAt).toBeInstanceOf(Date);
    expect(revoked.session.revokedAt).toEqual(revoked.link.revokedAt);
    expect(
      await tenant(orgId, (db) => portal.resolvePortalLink(db, orgId, other.token))
    ).not.toBeNull();
    expect(
      await tenant(orgId, (db) => portal.readPortalSession(db, orgId, other.sessionToken))
    ).not.toBeNull();

    const fresh = await signIn(closing.id);
    expect(
      await tenant(orgId, (db) => portal.readPortalSession(db, orgId, fresh.sessionToken))
    ).not.toBeNull();
  });

  it("shows and cancels only the session branch's requests", async () => {
    const { sessionToken } = await signIn(fx.branchId);
    const foreign = await tenant(orgId, (db) =>
      db.pharmacyCustomerPortalRequest.create({
        data: {
          organizationId: orgId,
          branchId: fx.otherBranchId,
          customerId: fx.customerId,
          kind: 'RX_ORDER',
          prescriptionFileRef: `synthetic-ref-${suffix}`,
          note: 'Other branch prescription',
        },
        select: { id: true },
      })
    );
    const own = await tenant(orgId, (db) =>
      db.pharmacyCustomerPortalRequest.create({
        data: {
          organizationId: orgId,
          branchId: fx.branchId,
          customerId: fx.customerId,
          kind: 'RX_ORDER',
          prescriptionFileRef: `synthetic-own-${suffix}`,
          note: 'Home branch prescription',
        },
        select: { id: true },
      })
    );
    const home = await tenant(orgId, async (db) => {
      const session = await portal.readPortalSession(db, orgId, sessionToken);
      return portal.readPortalHome(db, session!);
    });
    expect(home.requests.map((request) => request.id)).toEqual([own.id]);

    await expect(
      tenant(orgId, async (db) => {
        const session = await portal.readPortalSession(db, orgId, sessionToken);
        return portal.cancelPortalRequest(db, session!, foreign.id);
      })
    ).rejects.toMatchObject({ reason: 'REQUEST_NOT_FOUND' });
    const untouched = await tenant(orgId, (db) =>
      db.pharmacyCustomerPortalRequest.findUniqueOrThrow({
        where: { id: foreign.id },
        select: { status: true },
      })
    );
    expect(untouched.status).toBe('PENDING');
  });

  it('counts parallel wrong codes under a row lock so the limit holds', async () => {
    const { path } = await tenant(orgId, (db) =>
      portal.mintPortalLink(db, scopeFor(fx.branchId), fx.customerId)
    );
    const token = path.split('/').pop()!;
    let otp = '';
    await tenant(orgId, (db) =>
      portal.startPortalSignIn(db, orgId, token, async (input) => {
        otp = input.otp;
      })
    );
    const linkId = (await tenant(orgId, (db) => portal.resolvePortalLink(db, orgId, token)))!.id;
    const wrong = otp === '000000' ? '000001' : '000000';
    // Keep concurrent guesses within a small pool while crossing the attempt limit.
    for (let batch = 0; batch < 5; batch++) {
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          tenant(orgId, (db) => portal.verifyPortalSignIn(db, orgId, token, wrong))
        )
      );
      expect(results.every((result) => !result.ok)).toBe(true);
    }
    const link = await tenant(orgId, (db) =>
      db.pharmacyCustomerPortalLink.findUniqueOrThrow({
        where: { id: linkId },
        select: { otpFailedAttempts: true },
      })
    );
    // Out of twenty guesses, only the five the limit allows were ever checked.
    expect(link.otpFailedAttempts).toBe(portal.PORTAL_OTP_MAX_ATTEMPTS);
    const late = await tenant(orgId, (db) => portal.verifyPortalSignIn(db, orgId, token, otp));
    expect(late.ok).toBe(false);
  });
});
