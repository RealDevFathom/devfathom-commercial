import { PrismaPg } from '@prisma/adapter-pg';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';

import { PrismaClient } from '../../../src/generated/prisma/client';
import { encryptSecret } from '../../../src/lib/secret-crypto';
import { FIXTURE } from '../pharmacy-purchasing-fixture';

type Person = { id: string; name: string; email: string };
type Approver = Person & { setupKey: string };
type Branch = { id: string; name: string; city: string };

export type JourneyFixture = {
  organizationId: string;
  main: Branch;
  other: Branch;
  shelfId: string;
  supplierId: string;
  medicineId: string;
  actors: Record<'desktop' | 'phone', { clerk: Person; right: Approver; wrong: Approver }>;
};

/** Extend the existing local purchasing seed without changing it or any approval policy. */
async function seed() {
  const databaseUrl = new URL(process.env.JOURNEY_16_DATABASE_URL ?? '');
  if (
    !['postgres:', 'postgresql:'].includes(databaseUrl.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(databaseUrl.hostname) ||
    !databaseUrl.port ||
    ['5432', '6432'].includes(databaseUrl.port) ||
    !/(?:^|[_-])(?:e2e|test|disposable)(?:[_-]|$)/.test(databaseUrl.pathname.slice(1))
  ) {
    throw new Error('Journey 16 needs a disposable loopback database on an isolated port.');
  }

  const pool = new pg.Pool({ connectionString: databaseUrl.href });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    const {
      rows: [role],
    } = await pool.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    if (role?.rolsuper !== false || role?.rolbypassrls !== false) {
      throw new Error('Journey 16 must run with row-level security enforced.');
    }
    const organization = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.is_platform_admin', 'true', true)`;
      return tx.organization.findUniqueOrThrow({
        where: { slug: FIXTURE.organizationSlug },
        select: { id: true, requireApprovalAuthenticator: true },
      });
    });
    if (!organization.requireApprovalAuthenticator) {
      throw new Error('Journey 16 needs the default authenticator approval policy enabled.');
    }

    const organizationId = organization.id;
    const run = randomUUID().slice(0, 8);
    const password = await bcrypt.hash(FIXTURE.receiver.password, 10);
    // An active operator PIN enrollment is a prerequisite for offering a web approver.
    // The default policy still requires their authenticator code to prove the approval.
    const credentialHash = await bcrypt.hash('2468', 10);
    const fixture = await prisma.$transaction(
      async (tx): Promise<JourneyFixture> => {
        await tx.$queryRaw`SELECT set_config('app.current_organization_id', ${organizationId}, true)`;
        const main = await tx.pharmacyBranch.findUniqueOrThrow({
          where: { organizationId_code: { organizationId, code: FIXTURE.branch.code } },
          select: { id: true, name: true, city: true },
        });
        const other = await tx.pharmacyBranch.upsert({
          where: { organizationId_code: { organizationId, code: 'J16-EAST' } },
          update: {},
          create: {
            organizationId,
            code: 'J16-EAST',
            name: 'Synthetic East branch',
            addressLine: 'Journey 16 fixture',
            city: FIXTURE.branch.city,
            provinceCode: 'SD',
          },
          select: { id: true, name: true, city: true },
        });
        const shelf = await tx.pharmacyStockLocation.findUniqueOrThrow({
          where: {
            organizationId_branchId_code: {
              organizationId,
              branchId: main.id,
              code: FIXTURE.shelf.code,
            },
          },
          select: { id: true },
        });
        const supplier = await tx.pharmacySupplier.findUniqueOrThrow({
          where: { organizationId_name: { organizationId, name: FIXTURE.supplier.name } },
          select: { id: true },
        });
        const medicine = await tx.medicine.findFirstOrThrow({
          where: { organizationId, productName: FIXTURE.medicine.productName },
          select: { id: true },
        });

        async function actor(name: string, key: string, branches: Branch[], grants: string[]) {
          const user = await tx.user.create({
            data: {
              organizationId,
              email: `${key}-${run}@journey16.test`,
              name,
              password,
              department: 'pharmacy',
              title: name,
              role: 'EMPLOYEE',
            },
            select: { id: true, name: true, email: true },
          });
          await tx.userPermissionOverride.createMany({
            data: grants.map((capability) => ({
              organizationId,
              userId: user.id,
              capability,
              effect: 'ALLOW',
              reason: 'Journey 16 fixture',
            })),
          });
          await tx.pharmacyBranchAssignment.createMany({
            data: branches.map(({ id: branchId }) => ({
              organizationId,
              branchId,
              userId: user.id,
            })),
          });
          return user;
        }

        async function approver(name: string, key: string, branch: Branch, setupKey: string) {
          const user = await actor(
            name,
            key,
            [branch],
            ['pharmacy:procurement', 'pharmacy:procurement-approve']
          );
          const profile = await tx.restaurantStaffProfile.create({
            data: { organizationId, userId: user.id, displayName: user.name },
            select: { id: true },
          });
          await tx.restaurantOperatorCredential.create({
            data: { organizationId, staffProfileId: profile.id, type: 'PIN', credentialHash },
          });
          await tx.approvalAuthenticator.create({
            data: {
              organizationId,
              userId: user.id,
              encryptedSecret: encryptSecret(setupKey),
              enabledAt: new Date(),
            },
          });
          return { ...user, setupKey };
        }

        async function actors(view: 'desktop' | 'phone') {
          return {
            clerk: await actor(
              'Synthetic stock clerk',
              `clerk-${view}`,
              [main, other],
              ['pharmacy:inventory', 'pharmacy:procurement']
            ),
            right: await approver(
              'Synthetic main approver',
              `main-${view}`,
              main,
              'JBSWY3DPEHPK3PXP'
            ),
            wrong: await approver(
              'Synthetic east approver',
              `east-${view}`,
              other,
              'GEZDGNBVGY3TQOJQ'
            ),
          };
        }

        return {
          organizationId,
          main,
          other,
          shelfId: shelf.id,
          supplierId: supplier.id,
          medicineId: medicine.id,
          // A successful code is single-use. Different users let the two sizes run independently.
          actors: { desktop: await actors('desktop'), phone: await actors('phone') },
        };
      },
      { timeout: 15_000 }
    );

    const handle = path.join('playwright-artifacts', 'pharmacy-journey-16-fixture.json');
    mkdirSync(path.dirname(handle), { recursive: true });
    writeFileSync(handle, `${JSON.stringify(fixture, null, 2)}\n`, { mode: 0o600 });
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

seed().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
