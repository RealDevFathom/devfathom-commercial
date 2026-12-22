import { randomUUID } from 'node:crypto';
import { seedDepartments } from '@/lib/test-support/departments';
import { appendControlledPurchaseEntries } from '@/lib/pharmacy/controlled-register';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';
import { pharmacyReportsRouter } from '@/server/routers/pharmacy-reports';

export async function createApprovalReader(
  db: ScopedDb,
  organizationId: string,
  branchId: string,
  capabilities: string[]
) {
  await seedDepartments(db, [organizationId], ['LEADERSHIP']);
  const role = await db.organizationRole.create({
    data: {
      key: randomUUID(),
      name: 'Fixture reader',
      permissions: {
        create: capabilities.map((capability) => ({ capability, effect: 'ALLOW' as const })),
      },
    },
  });
  const user = await db.user.create({
    data: {
      name: 'Fixture reader',
      email: randomUUID() + '@example.test',
      organizationRoleId: role.id,
      department: 'LEADERSHIP',
      title: 'Dashboard reader',
      role: 'EMPLOYEE',
    },
  });
  await db.pharmacyBranchAssignment.create({ data: { branchId, userId: user.id } });
  return user.id;
}

export function approvalCaller(db: ScopedDb, organizationId: string, userId: string) {
  const ctx = {
    db,
    organization: { id: organizationId, vertical: 'PHARMACY', timezone: 'Asia/Karachi' },
    entitlements: {
      organizationId,
      enabledModules: [
        'pharmacy-reports',
        'pharmacy-procurement',
        'pharmacy-safety',
        'pharmacy-dispensing',
        'pharmacy-inventory',
      ],
      modules: [],
    },
    session: {
      user: {
        id: userId,
        organizationId,
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        department: 'LEADERSHIP',
      },
    },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext;
  return pharmacyReportsRouter.createCaller(ctx);
}

export async function seedApprovalQueues(
  db: ScopedDb,
  organizationId: string,
  branchId: string,
  reviewerId: string,
  editorId: string,
  medicineId: string,
  saleLineId: string
) {
  const supplier = await db.pharmacySupplier.create({
    data: { name: 'Fixture distributor', authorized: true },
  });
  await db.pharmacySupplierLicence.create({
    data: {
      supplierId: supplier.id,
      licenceType: 'DRUG_SALE',
      licenceNumber: randomUUID(),
      issuingAuthority: 'Fixture agency',
      issuedAt: new Date('2026-01-01'),
      expiresAt: new Date('2031-01-01'),
      verifiedAt: new Date('2026-01-02'),
    },
  });
  const order = await db.pharmacyPurchaseOrder.create({
    data: {
      branchId,
      supplierId: supplier.id,
      reference: 'Fixture PO',
      createdByUserId: editorId,
      status: 'SUBMITTED',
    },
  });
  const relationship = await db.pharmacySupplierRelationship.create({
    data: { branchId, supplierId: supplier.id },
  });
  const link = await db.pharmacySupplierActionLink.create({
    data: {
      supplierRelationshipId: relationship.id,
      branchId,
      purchaseOrderId: order.id,
      tokenHash: randomUUID(),
      expiresAt: new Date('2031-01-01'),
      createdByUserId: editorId,
    },
  });
  const submissionId = randomUUID();
  await db.pharmacySupplierSubmission.create({
    data: {
      branchId,
      id: submissionId,
      actionLinkId: link.id,
      versionGroupId: submissionId,
      version: 1,
      kind: 'SUBSTITUTION_PROPOSAL',
      source: 'SIGNED_LINK',
      idempotencyKey: randomUUID(),
      payload: { proposal: true, description: 'Synthetic pack' },
    },
  });
  for (const operation of ['setPackPrice', 'UPDATE_MEDICINE']) {
    await db.pharmacyCatalogueEdit.create({
      data: {
        medicineId,
        editorId,
        operation,
        expectedUpdatedAt: new Date(),
        changes:
          operation === 'setPackPrice'
            ? { json: { branchId, packLevelId: medicineId } }
            : { productName: 'Fixture medicine' },
      },
    });
  }

  const patient = await db.pharmacyPatient.create({ data: { displayName: 'Fixture patient' } });
  const prescriber = await db.pharmacyPrescriber.create({
    data: { name: 'Fixture prescriber', registrationNumber: randomUUID() },
  });
  const rx = await db.prescription.create({
    data: {
      patientId: patient.id,
      prescriberId: prescriber.id,
      sourceKind: 'PAPER_IMAGE',
      sourceFileRef: 'fixture-rx',
      validFrom: new Date('2026-01-01'),
      validUntil: new Date('2026-12-31'),
      capturedByUserId: editorId,
    },
  });
  const line = await db.prescriptionLine.create({
    data: {
      prescriptionId: rx.id,
      lineNumber: 1,
      medicineId,
      presentationId: medicineId,
      authorizedCanonicalUnits: 1,
      directions: 'Synthetic directions',
    },
  });
  await db.pharmacyPharmacistReviewItem.create({
    data: { prescriptionLineId: line.id, saleLineId, requestedByUserId: editorId },
  });

  const movement = await db.pharmacyStockMovement.findFirstOrThrow({
    where: { branchId, quantityUnits: { gt: 0 } },
    include: { lot: { include: { batch: true } } },
  });
  await appendControlledPurchaseEntries(db, {
    organizationId,
    branchId,
    recordedByUserId: editorId,
    witnessedByUserId: reviewerId,
    signatureRef: 'fixture-receipt',
    lines: [
      {
        medicineId,
        manufacturer: 'Fixture maker',
        inventoryLotId: movement.inventoryLotId,
        stockMovementId: movement.id,
        batchNumber: movement.lot.batch.batchNumber!,
        quantityCanonicalUnits: movement.quantityUnits,
        counterpartyName: supplier.name,
      },
    ],
  });
  const entry = await db.pharmacyControlledRegisterEntry.findFirstOrThrow({
    where: { branchId, stockMovementId: movement.id },
  });
  await db.pharmacyRegisterIncident.create({
    data: { branchId, registerEntryId: entry.id, expectedBalance: 12, actualBalance: 11 },
  });
  await db.pharmacyInventoryCount.createMany({
    data: [
      { branchId, createdById: editorId, status: 'AWAITING_COAUTH', varianceThreshold: 2 },
      { branchId, createdById: editorId, status: 'OPEN', varianceThreshold: 2 },
      { branchId, createdById: reviewerId, status: 'AWAITING_COAUTH', varianceThreshold: 2 },
    ],
  });
}
