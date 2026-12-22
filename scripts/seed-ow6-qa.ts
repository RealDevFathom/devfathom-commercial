/**
 * OW6 visual QA fixtures, on top of the PH-POS counter E2E seed (scripts/seed-pharmacy-e2e.ts).
 *
 * Adds only what the organisation-wide-access screens need, all under fixed `ow6_` ids so a second
 * run changes nothing:
 *
 *   - a second active branch with a store, so "every branch" differs from "one branch";
 *   - the owner (system Owner role, role ADMIN), a person limited to the first branch, and a
 *     converted administrator whose all-branches grant waits for the owner's "Keep access";
 *   - three open recalls: untracked stock at both branches acknowledged by one branch, the same
 *     acknowledged by both, and one touching no stock.
 *
 * Stock is posted through the real `receiveLot` (balances are a projection). Disposable lane only:
 * it refuses any database `resolvePharmacyE2eDatabaseUrl` refuses.
 * Run: PHARMACY_E2E=1 bunx tsx scripts/seed-ow6-qa.ts
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { hashSync } from 'bcryptjs';
import 'dotenv/config';
import pg from 'pg';

import { PrismaClient } from '../src/generated/prisma/client.js';
import { moduleDefinitionForKey } from '../src/lib/module-catalog.js';
import { receiveLot } from '../src/lib/pharmacy/stock-ledger.js';
import type { ScopedDb } from '../src/lib/tenancy/scoped-db.js';
import { PHARMACY_E2E } from '../tests/e2e/pharmacy-counter-fixture.js';
import { resolvePharmacyE2eDatabaseUrl } from './pharmacy-e2e-environment.js';

const OW6 = {
  branchB: { id: 'ow6_branch_b', code: 'OW6-2', name: 'Johar Town Branch' },
  locationB: 'ow6_location_b',
  password: process.env.PHARMACY_E2E_ADMIN_PASSWORD ?? '',
  owner: { id: 'ow6_user_owner', name: 'Hina Owner', email: 'hina.owner@ow6.example.test' },
  oneBranch: {
    id: 'ow6_user_one_branch',
    name: 'Bilal One-Branch',
    email: 'bilal.onebranch@ow6.example.test',
  },
  converted: {
    id: 'ow6_user_converted',
    name: 'Sana Converted',
    email: 'sana.converted@ow6.example.test',
  },
  recalls: { check: 'ow6_recall_check', all: 'ow6_recall_all', none: 'ow6_recall_none' },
} as const;

const url = resolvePharmacyE2eDatabaseUrl();
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname))
  throw new Error('The OW6 QA fixtures need loopback PostgreSQL.');
const pool = new pg.Pool({ connectionString: url });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
const org = PHARMACY_E2E.organizationId;

async function asTenant(run: (tx: Tx) => Promise<void>) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `SELECT set_config('app.is_platform_admin', 'false', true), set_config('app.current_organization_id', $1, true)`,
      org
    );
    await run(tx);
  });
}

const roleCapabilities: Record<string, string[]> = {
  ow6_role_owner: ['*'],
  ow6_role_one_branch: [
    'admin:access',
    'pharmacy:inventory',
    'pharmacy:manage',
    'pharmacy:procurement',
    'pharmacy:safety',
    'reports:financial',
    'reports:operational',
  ],
  ow6_role_plain: ['admin:access'],
};

/** The Team screen's member management needs the Administration module licensed. */
async function licenseAdmin() {
  const definition = moduleDefinitionForKey('admin');
  if (!definition) throw new Error('Unknown module key: admin');
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `SELECT set_config('app.is_platform_admin', 'true', true), set_config('app.current_organization_id', '', true)`
    );
    const adminModule = await tx.platformModule.upsert({
      where: { key: 'admin' },
      update: { active: true },
      create: {
        id: 'module_pharmacy_counter_e2e_admin',
        key: 'admin',
        name: definition.name,
        category: definition.category,
        routePrefix: definition.routePrefix,
        band: definition.band,
        vertical: definition.vertical,
        active: true,
      },
    });
    await tx.platformPackageModule.upsert({
      where: { packageId_moduleId: { packageId: PHARMACY_E2E.packageId, moduleId: adminModule.id } },
      update: { enabled: true },
      create: {
        id: 'package_module_pharmacy_counter_e2e_admin',
        packageId: PHARMACY_E2E.packageId,
        moduleId: adminModule.id,
        enabled: true,
      },
    });
  });
}

async function seedPeople() {
  const password = hashSync(OW6.password, 10);
  await asTenant(async (tx) => {
    await tx.$executeRawUnsafe(
      `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode",active,"updatedAt")
       VALUES ($1,$2,$3,$4,'Synthetic road','Lahore','PB',true,now()) ON CONFLICT (id) DO NOTHING`,
      OW6.branchB.id,
      org,
      OW6.branchB.code,
      OW6.branchB.name
    );
    await tx.$executeRawUnsafe(
      `INSERT INTO pharmacy_stock_locations (id,"organizationId","branchId",code,name,kind,"updatedAt")
       VALUES ($1,$2,$3,'STORE-2','Store room','STORE',now()) ON CONFLICT (id) DO NOTHING`,
      OW6.locationB,
      org,
      OW6.branchB.id
    );
    // The system Owner role: reuse the organisation's when it has one, else add ours.
    const owner = await tx.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM organization_roles WHERE "organizationId"=$1 AND key='owner'`,
      org
    );
    const ownerRoleId = owner[0]?.id ?? 'ow6_role_owner';
    if (!owner[0])
      await tx.$executeRawUnsafe(
        `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,'owner','Owner',true,now())`,
        ownerRoleId,
        org
      );
    for (const [roleId, caps] of Object.entries(roleCapabilities)) {
      if (roleId === 'ow6_role_owner') {
        if (!owner[0])
          await tx.$executeRawUnsafe(
            `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,'*','ALLOW') ON CONFLICT DO NOTHING`,
            `${roleId}_all`,
            org,
            roleId
          );
        continue;
      }
      await tx.$executeRawUnsafe(
        `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,$1,$1,false,now()) ON CONFLICT (id) DO NOTHING`,
        roleId,
        org
      );
      for (const cap of caps)
        await tx.$executeRawUnsafe(
          `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,$4,'ALLOW') ON CONFLICT DO NOTHING`,
          `${roleId}_${cap}`,
          org,
          roleId,
          cap
        );
    }
    const people: [typeof OW6.owner, string][] = [
      [OW6.owner, ownerRoleId],
      [OW6.oneBranch, 'ow6_role_one_branch'],
      [OW6.converted, 'ow6_role_plain'],
    ];
    for (const [person, roleId] of people)
      await tx.$executeRawUnsafe(
        `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,password,role,department,title,status,"updatedAt")
         VALUES ($1,$2,$3,$4,$5,$6,'ADMIN','LEADERSHIP','Pharmacy',  'ACTIVE',now())
         ON CONFLICT (id) DO UPDATE SET password=EXCLUDED.password`,
        person.id,
        org,
        roleId,
        person.name,
        person.email,
        password
      );
    // Assignments: the owner and the converted administrator work at the first branch, as does the
    // one-branch person (and only there).
    for (const person of [OW6.owner, OW6.oneBranch, OW6.converted])
      await tx.$executeRawUnsafe(
        `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId",active,"updatedAt")
         VALUES ($1,$2,$3,$4,true,now()) ON CONFLICT (id) DO NOTHING`,
        `ow6_pba_${person.id}`,
        org,
        PHARMACY_E2E.branchId,
        person.id
      );
    // `*` does not confer the sensitive safety grant; the recall screen needs it by name.
    await tx.$executeRawUnsafe(
      `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"createdById","updatedAt")
       VALUES ('ow6_override_owner_safety',$1,$2,'pharmacy:safety','ALLOW','Recall screen check',$2,now())
       ON CONFLICT (id) DO NOTHING`,
      org,
      OW6.owner.id
    );
    // The conversion grant: no creator, the conversion's reason. "Keep access" rewrites both.
    await tx.$executeRawUnsafe(
      `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"createdById","updatedAt")
       VALUES ($1,$2,$3,'pharmacy:all-branches','ALLOW','Converted from administrator branch exception',NULL,now())
       ON CONFLICT (id) DO NOTHING`,
      'ow6_override_converted',
      org,
      OW6.converted.id
    );
  });
}

async function seedStockAndRecalls() {
  const med = PHARMACY_E2E.medicines;
  const lots: { medicine: typeof med.syrup | typeof med.otc; branchId: string; stock: string }[] = [
    { medicine: med.syrup, branchId: PHARMACY_E2E.branchId, stock: PHARMACY_E2E.stockLocationId },
    { medicine: med.syrup, branchId: OW6.branchB.id, stock: OW6.locationB },
    { medicine: med.otc, branchId: PHARMACY_E2E.branchId, stock: PHARMACY_E2E.stockLocationId },
    { medicine: med.otc, branchId: OW6.branchB.id, stock: OW6.locationB },
  ];
  for (const { medicine, branchId, stock } of lots) {
    const ref = `OW6-UNTRACKED-${medicine.batchNumber}-${branchId}`;
    await asTenant(async (tx) => {
      const exists = await tx.pharmacyInventoryLot.findFirst({
        where: { organizationId: org, supplierInvoiceRef: ref },
        select: { id: true },
      });
      if (exists) return;
      await receiveLot(
        tx as unknown as ScopedDb,
        { organizationId: org, branchId, actorId: PHARMACY_E2E.adminId },
        {
          manufacturingBatchId: medicine.batchId,
          packLevelId: Object.values(medicine.packLevelIds)[0]!,
          stockLocationId: stock,
          unitsPerPack: medicine.unitsPerPack,
          supplierName: 'Fathom Distributors E2E',
          supplierInvoiceRef: ref,
          unitCostMinor: 100,
          printedMrpMinor: medicine.printedMrpMinor,
          receivedExpiresAt: null,
          receivedExpiryPrecision: null,
          untracked: true,
          quantityUnits: 40,
          idempotencyKey: `ow6-${ref}`,
          receivedAt: new Date('2026-08-01T00:00:00.000Z'),
        }
      );
    });
  }
  await asTenant(async (tx) => {
    const notices: [string, string, string | null][] = [
      [OW6.recalls.check, 'OW6-RECALL-CHECK', med.syrup.id],
      [OW6.recalls.all, 'OW6-RECALL-ALL', med.otc.id],
      [OW6.recalls.none, 'OW6-RECALL-NONE', med.rx.id],
    ];
    for (const [id, reference, medicineId] of notices)
      await tx.$executeRawUnsafe(
        `INSERT INTO pharmacy_recall_notices (id,"organizationId","medicineId",reference,reason,status,"createdById")
         VALUES ($1,$2,$3,$4,'Synthetic recall for the OW6 visual check','OPEN',$5) ON CONFLICT (id) DO NOTHING`,
        id,
        org,
        medicineId,
        reference,
        PHARMACY_E2E.adminId
      );
    // The recall list shows recalls a person confirmed from a DRAP alert, so each notice has one.
    for (const [id, reference] of [
      [OW6.recalls.check, 'OW6-RECALL-CHECK'],
      [OW6.recalls.all, 'OW6-RECALL-ALL'],
      [OW6.recalls.none, 'OW6-RECALL-NONE'],
    ] as const)
      await tx.$executeRawUnsafe(
        `INSERT INTO pharmacy_drap_ingests (id,"organizationId","sourceReference",adapter,kind,"payloadHash","recallPayload","matchStatus","matchDetails","recallNoticeId","reviewStatus","reviewedById","reviewedAt","ingestedById")
         VALUES ($1,$2,$3,'MANUAL','RECALL'::"PharmacyDrapNoticeKind",$1,'{}'::jsonb,'MATCHED'::"PharmacyDrapMatchStatus",'{}'::jsonb,$4,'CONFIRMED'::"PharmacyDrapReviewStatus",$5,now(),$5)
         ON CONFLICT (id) DO NOTHING`,
        `ow6_ingest_${id}`,
        org,
        reference,
        id,
        PHARMACY_E2E.adminId
      );
    const acks: [string, string][] = [
      [OW6.recalls.check, PHARMACY_E2E.branchId],
      [OW6.recalls.all, PHARMACY_E2E.branchId],
      [OW6.recalls.all, OW6.branchB.id],
    ];
    for (const [notice, branchId] of acks)
      await tx.$executeRawUnsafe(
        `INSERT INTO pharmacy_recall_acknowledgements (id,"organizationId","recallNoticeId","branchId","actorId")
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        `ow6_ack_${notice}_${branchId}`,
        org,
        notice,
        branchId,
        PHARMACY_E2E.adminId
      );
  });
}

async function main() {
  try {
    await licenseAdmin();
    await seedPeople();
    await seedStockAndRecalls();
    console.log('OW6 QA fixtures ready.');
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

void main();
