import { randomUUID } from 'node:crypto';

import { DRAP_REGISTRY_RIGHTS, MANUAL_FILE_RIGHTS } from '@/lib/pharmacy/reference-connectors';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { pharmacyMedicineRouter } from '@/server/routers/pharmacy-medicine';

export type Api = ReturnType<typeof pharmacyMedicineRouter.createCaller>;
export type Name = keyof Api;

export const effectiveFrom = new Date('2025-01-01T00:00:00Z');

const stagedOperation = 'createStagedMedicines';
const rights = [
  'admin:access',
  'pharmacy:catalogue-edit',
  'pharmacy:catalogue-review',
  'pharmacy:inventory',
  'pharmacy:safety',
  'pharmacy:manage',
];

export function fixtures() {
  const prefix = `d12_${randomUUID().replaceAll('-', '')}`;
  const a = `${prefix}_a`;
  const b = `${prefix}_b`;
  return {
    a,
    b,
    editor: { id: `${a}_editor`, org: a },
    reviewer: { id: `${a}_reviewer`, org: a },
    sibling: { id: `${a}_sibling`, org: a },
    unprivileged: { id: `${a}_unprivileged`, org: a },
    outsider: { id: `${b}_outsider`, org: b },
    id: (key: string) => `${prefix}_${key}`,
  };
}

export type Fixtures = ReturnType<typeof fixtures>;

export async function seed(
  scoped: typeof import('@/lib/tenancy/scoped-db'),
  tx: ScopedDb,
  f: Fixtures
) {
  const { a, b, id } = f;
  for (const org of [a, b]) {
    await tx.$executeRaw`INSERT INTO organizations
      (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
      VALUES (${org}, ${org}, ${org}, ${org}, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`;
    await scoped.withOrganizationDefaults(tx, org, async (db) => {
      const { seedDepartments } = await import('@/lib/test-support/departments');
      await seedDepartments(db, [org], ['LEADERSHIP']);
      for (const [branchId, code] of org === a
        ? [
            [id('branch'), 'A'],
            [id('sibling'), 'S'],
          ]
        : [[id('foreignBranch'), 'B']]) {
        await db.pharmacyBranch.create({
          data: {
            id: branchId,
            code,
            name: branchId,
            addressLine: 'Synthetic Street 1',
            city: 'Example',
            provinceCode: 'PB',
          },
        });
      }
      const people = org === a ? [f.editor, f.reviewer, f.sibling, f.unprivileged] : [f.outsider];
      for (const user of people) {
        const role = await db.organizationRole.create({
          data: {
            key: user.id,
            name: user.id,
            permissions: {
              create: (user === f.unprivileged ? ['reports:operational'] : rights).map(
                (capability) => ({ capability, effect: 'ALLOW' })
              ),
            },
          },
        });
        await db.user.create({
          data: {
            id: user.id,
            name: user.id,
            email: `${user.id}@example.test`,
            title: 'Synthetic catalogue member',
            department: 'LEADERSHIP',
            status: 'ACTIVE',
            role: 'EMPLOYEE',
            organizationRoleId: role.id,
          },
        });
        await db.pharmacyBranchAssignment.create({
          data: {
            userId: user.id,
            branchId:
              org === b ? id('foreignBranch') : user === f.sibling ? id('sibling') : id('branch'),
          },
        });
      }
      if (org !== a) return;

      await db.ingredient.create({ data: { id: id('ingredient'), name: id('ingredient') } });
      const item = await db.medicine.create({
        data: {
          id: id('medicine'),
          productName: id('medicine'),
          drapRegistrationNumber: id('catalogueRegistration'),
          productFamily: 'FRONT_SHOP',
          saleable: true,
        },
      });
      await db.medicine.create({
        data: {
          id: id('duplicate'),
          productName: item.productName,
          productFamily: 'FRONT_SHOP',
          saleable: true,
        },
      });
      await db.presentation.create({
        data: { id: id('presentation'), medicineId: item.id, presentation: 'Synthetic unit' },
      });
      await db.packLevel.create({
        data: {
          id: id('pack'),
          presentationId: id('presentation'),
          versionGroupId: id('version'),
          level: 'UNIT',
          version: 1,
          unitsPerParent: 1,
          effectiveFrom,
        },
      });
      await db.medicinePackMrp.create({
        data: {
          id: id('mrp'),
          packLevelId: id('pack'),
          batchReference: id('mrp'),
          printedMrpMinor: 100,
        },
      });
      await db.medicineAlias.create({
        data: {
          medicineId: item.id,
          type: 'LEGACY_CODE',
          value: id('scan'),
          normalizedValue: id('scan').replaceAll('_', ''),
        },
      });
      await db.pharmacyPackPrice.create({
        data: {
          presentationId: id('presentation'),
          packLevelId: id('pack'),
          branchId: id('branch'),
          isOverride: true,
          mrpMinor: 100,
          sellingPriceMinor: 90,
          effectiveFrom,
          source: 'manual',
          createdById: f.editor.id,
        },
      });
      await db.pharmacyReferenceConnector.create({
        data: {
          key: 'manual-file',
          label: id('connector'),
          schedule: { kind: 'MANUAL' },
          createdBy: f.editor.id,
        },
      });

      const reference = await db.pharmacyReferenceConnector.create({
        data: {
          key: 'drap-registry',
          label: 'Synthetic registry upload',
          schedule: { kind: 'MANUAL' },
          createdBy: f.editor.id,
        },
      });
      const run = await db.pharmacyReferenceConnectorRun.create({
        data: {
          connectorId: reference.id,
          inputDigest: 'd'.repeat(64),
          batchId: id('drapBatch'),
          fileName: 'synthetic-registry.csv',
          status: 'COMPLETED',
          triggerKind: 'MANUAL',
          triggeredBy: f.editor.id,
        },
      });
      const values = {
        productName: id('medicine'),
        drapRegistrationNumber: id('drapRegistration'),
        rx: 'false',
        controlled: 'false',
      };
      await db.pharmacyReferenceConnectorProposal.create({
        data: {
          id: id('drapReference'),
          connectorId: reference.id,
          runId: run.id,
          inputDigest: run.inputDigest,
          rowSourceKey: '1',
          payload: {
            values,
            source: {
              connectorId: 'drap-registry',
              label: reference.label,
              fileName: run.fileName,
              batchId: run.batchId,
              rowSourceKey: '1',
              rights: { ...DRAP_REGISTRY_RIGHTS },
            },
          },
        },
      });
      await db.medicinePublicationBatch.create({
        data: {
          id: id('publication'),
          status: 'PUBLISHED',
          publishedBy: f.reviewer.id,
          publishedAt: effectiveFrom,
        },
      });
      const historicalNotice = await db.pharmacyDrapIngest.create({
        data: {
          kind: 'PRICE',
          sourceReference: id('historicalNotice'),
          payloadHash: 'b'.repeat(64),
          adapter: 'FILE',
          matchStatus: 'MATCHED',
          matchDetails: { medicineId: item.id },
          ingestedById: f.editor.id,
        },
      });
      const alertNotice = await db.pharmacyDrapIngest.create({
        data: {
          kind: 'PRICE',
          sourceReference: id('alertNotice'),
          payloadHash: 'c'.repeat(64),
          adapter: 'FILE',
          matchStatus: 'MATCHED',
          matchDetails: { medicineId: item.id },
          ingestedById: f.editor.id,
        },
      });
      await db.pharmacyPriceChangeProposal.create({
        data: {
          id: id('priceProposal'),
          ingestId: historicalNotice.id,
          medicineId: item.id,
          currentPriceMinor: 90,
          notifiedPriceMinor: 100,
          effectiveDate: effectiveFrom,
        },
      });
      await db.pharmacyDrapPriceAlert.create({
        data: {
          id: id('alert'),
          ingestId: alertNotice.id,
          medicineId: item.id,
          notifiedPriceMinor: 100,
          effectiveDate: effectiveFrom,
        },
      });
      for (const [key, field, value] of [
        ['assertion', 'productName', id('medicine')],
        ['formAssertion', 'dosageForm', 'Unit'],
        ['packAssertion', 'pack', '1 unit'],
      ]) {
        await db.medicineProvenance.create({
          data: {
            id: id(key),
            medicineId: item.id,
            field,
            source: 'D12 fixture',
            sourceType: 'USER',
            retrievedAt: effectiveFrom,
            editorId: f.editor.id,
            status: 'UNREVIEWED',
            assertedValue: {
              value,
              connectorId: 'manual-file',
              sourceLabel: 'D12 fixture',
              batchId: id('assertionBatch'),
              rowSourceKey: '1',
              rights: { ...MANUAL_FILE_RIGHTS },
              blockingIssues: [],
            },
          },
        });
      }
      await db.medicine.create({
        data: {
          id: id('candidate'),
          productName: id('candidate'),
          productFamily: 'FRONT_SHOP',
          provenance: {
            create: {
              field: 'productName',
              source: 'D12 fixture',
              sourceType: 'USER',
              retrievedAt: effectiveFrom,
              editorId: f.editor.id,
              status: 'UNREVIEWED',
              assertedValue: id('candidate'),
            },
          },
        },
      });
      await db.medicineProvenance.create({
        data: {
          medicineId: item.id,
          field: 'purchasePriceMinor',
          source: 'D12 fixture',
          sourceType: 'IMPORT',
          retrievedAt: effectiveFrom,
          editorId: f.editor.id,
          status: 'UNREVIEWED',
          assertedValue: 41,
        },
      });
      await db.pharmacyMigrationSource.create({
        data: {
          id: id('source'),
          kind: 'EXCEL_CSV',
          fileName: 'synthetic.csv',
          contentHash: 'a'.repeat(64),
          byteSize: BigInt(12),
        },
      });
      for (const key of ['batch', 'approvedBatch', 'requestBatch']) {
        await db.pharmacyMigrationBatch.create({
          data: {
            id: id(key),
            label: id(key),
            sourceId: id('source'),
            status: 'PROFILED',
            profiledAt: effectiveFrom,
            rowCount: 1,
            profilerVersion: 'd12',
          },
        });
        await db.pharmacyMigrationRow.create({
          data: {
            batchId: id(key),
            sourceKey: id(key),
            rowNumber: 1,
            rawPayload: {},
            targetModelKey: 'med.product',
            productName: id(`product_${key}`),
            packLabel: '1 unit',
            packFactor: BigInt(1),
          },
        });
      }
      for (const [key, batch, status] of [
        ['edit', 'batch', 'PENDING'],
        ['approvedEdit', 'approvedBatch', 'APPROVED'],
      ]) {
        await db.pharmacyCatalogueEdit.create({
          data: {
            id: id(key),
            editorId: f.editor.id,
            operation: stagedOperation,
            expectedUpdatedAt: effectiveFrom,
            changes: {
              json: {
                batchId: id(batch),
                sourceSha256: 'a'.repeat(64),
                reorderBranchId: id('branch'),
              },
            },
          },
        });
        if (status === 'APPROVED') {
          await db.pharmacyCatalogueEdit.update({
            where: { id: id(key) },
            data: { status, reviewerId: f.reviewer.id, reviewedAt: effectiveFrom },
          });
        }
      }
    });
  }
}

export function calls(f: Fixtures, absent = false) {
  const id = (key: string) => f.id(absent ? `absent_${key}` : key);
  const price = {
    packLevelId: id('pack'),
    branchId: id('branch'),
    mrpMinor: 120,
    sellingPriceMinor: 110,
    effectiveFrom,
  };
  const payload = { assertionIds: [id('assertion')] };
  return {
    catalogueEdits: (api) => api.catalogueEdits(),
    catalogueSelfApproval: (api) => api.catalogueSelfApproval(),
    catalogueQueueAccess: (api) => api.catalogueQueueAccess(),
    proposeCatalogueEdit: (api) =>
      api.proposeCatalogueEdit({
        medicineId: id('medicine'),
        changes: { productName: id('renamed') },
      }),
    decideCatalogueEdit: (api) =>
      api.decideCatalogueEdit({ editId: id('edit'), decision: 'REJECT' }),
    priceNotices: (api) => api.priceNotices(),
    confirmPrices: (api) => api.confirmPrices({ proposalIds: [id('priceProposal')] }),
    ingestPriceNotices: (api) =>
      api.ingestPriceNotices({
        contents: JSON.stringify([
          {
            kind: 'PRICE',
            sourceReference: id('notice'),
            drapRegistrationNumber: id('catalogueRegistration'),
            notifiedPriceMinor: 100,
            effectiveDate: '2025-01-01',
          },
        ]),
      }),
    drapPriceAlerts: (api) => api.drapPriceAlerts({ medicineIds: [id('medicine')] }),
    dismissDrapPriceAlert: (api) => api.dismissDrapPriceAlert({ alertId: id('alert') }),
    setPackPrice: (api) => api.setPackPrice(price),
    priceOverrides: (api) => api.priceOverrides({ branchId: id('branch') }),
    configureReferenceConnector: (api) =>
      api.configureReferenceConnector({ label: id('connectorNew'), schedule: { kind: 'MANUAL' } }),
    referenceConnectorState: (api) => api.referenceConnectorState(),
    runReferenceConnectorNow: (api) =>
      api.runReferenceConnectorNow({
        connectorId: 'manual-file',
        batchId: id('connectorBatch'),
        fileName: 'synthetic.csv',
        rows: [
          {
            batchId: id('connectorBatch'),
            rowSourceKey: '1',
            values: { productName: id('connectorProduct') },
            blockingIssues: [],
            assertions: [
              {
                field: 'productName',
                value: id('connectorProduct'),
                source: 'synthetic.csv',
                sourceType: 'IMPORT',
                retrievedAt: effectiveFrom.toISOString(),
                batchId: id('connectorBatch'),
                rowSourceKey: '1',
                rights: MANUAL_FILE_RIGHTS,
              },
            ],
          },
        ],
      }),
    referenceConnectorProposals: (api) => api.referenceConnectorProposals(),
    decideReferenceConnectorProposal: (api) =>
      api.decideReferenceConnectorProposal({
        proposalId: id('drapReference'),
        decision: 'REJECT',
      }),
    referenceCandidates: (api) => api.referenceCandidates(),
    createIngredient: (api) => api.createIngredient({ name: id('newIngredient') }),
    createStagedMedicines: (api) =>
      api.createStagedMedicines({ batchId: id('requestBatch'), branchId: id('branch') }),
    proposedImport: (api) => api.proposedImport({ editId: id('edit') }),
    stagedMedicineCreation: (api) => api.stagedMedicineCreation({ batchId: id('batch') }),
    runStagedMedicineCreation: (api) =>
      api.runStagedMedicineCreation({ batchId: id('approvedBatch') }),
    createMedicine: (api) =>
      api.createMedicine({
        productName: id('new'),
        productFamily: 'PHARMACEUTICAL',
        strengths: [{ ingredientId: id('ingredient'), value: 1, unit: 'mg' }],
      }),
    drapReferenceSearch: (api) => api.drapReferenceSearch({ query: id('medicine') }),
    addMedicineDraft: (api) =>
      api.addMedicineDraft({
        productName: id('draft'),
        drapRegistrationNumber: id('drapRegistration'),
        strength: '1 mg',
        dosageForm: 'Tablet',
        pack: '1 tablet',
        rx: false,
        controlled: false,
        drapReferenceId: id('drapReference'),
      }),
    setRetailDetails: (api) =>
      api.setRetailDetails({
        medicineId: id('medicine'),
        retailPriceMinor: 150,
        retailCategory: 'Synthetic',
      }),
    get: (api) => api.get({ id: id('medicine') }),
    createPackLevel: (api) =>
      api.createPackLevel({
        presentationId: id('presentation'),
        versionGroupId: id('newPack'),
        level: 'BOX',
        unitsPerParent: 10,
        effectiveFrom,
      }),
    revisePackLevel: (api) =>
      api.revisePackLevel({
        id: id('pack'),
        unitsPerParent: 2,
        effectiveFrom: new Date('2025-02-01'),
      }),
    recordPrintedMrp: (api) =>
      api.recordPrintedMrp({
        packLevelId: id('pack'),
        batchReference: id('newMrp'),
        printedMrpMinor: 120,
      }),
    deriveLooseUnitPrice: (api) =>
      api.deriveLooseUnitPrice({ mrpId: id('mrp'), canonicalUnitsInPack: 1 }),
    addBarcode: (api) =>
      api.addBarcode({ presentationId: id('presentation'), type: 'INTERNAL', code: id('barcode') }),
    setPackBarcode: (api) =>
      api.setPackBarcode({ packLevelId: id('pack'), type: 'INTERNAL', code: id('packBarcode') }),
    addAlias: (api) =>
      api.addAlias({ medicineId: id('medicine'), type: 'LEGACY_CODE', value: id('alias') }),
    resolveScan: (api) => api.resolveScan({ code: id('scan') }),
    search: (api) => api.search({ query: id('medicine') }),
    duplicateGroups: (api) => api.duplicateGroups(),
    recordReviewDecision: (api) =>
      api.recordReviewDecision({
        duplicateKey: id('duplicateKey'),
        medicineIds: [id('medicine')],
        action: 'DEFER',
        payload,
      }),
    publishAssertions: (api) => api.publishAssertions(payload),
    supersedePublication: (api) => api.supersedePublication({ batchId: id('publication') }),
  } satisfies Record<Name, (api: Api) => Promise<unknown>>;
}

export const mutations = [
  'proposeCatalogueEdit',
  'decideCatalogueEdit',
  'confirmPrices',
  'ingestPriceNotices',
  'dismissDrapPriceAlert',
  'setPackPrice',
  'configureReferenceConnector',
  'runReferenceConnectorNow',
  'decideReferenceConnectorProposal',
  'createIngredient',
  'createStagedMedicines',
  'runStagedMedicineCreation',
  'createMedicine',
  'addMedicineDraft',
  'setRetailDetails',
  'createPackLevel',
  'revisePackLevel',
  'recordPrintedMrp',
  'addBarcode',
  'setPackBarcode',
  'addAlias',
  'recordReviewDecision',
  'publishAssertions',
  'supersedePublication',
] as const satisfies readonly Name[];

export const memberReads = new Set<Name>([
  'catalogueQueueAccess',
  'get',
  'deriveLooseUnitPrice',
  'resolveScan',
  'search',
]);
export const ownTenantWrites = new Set<Name>([
  'configureReferenceConnector',
  'runReferenceConnectorNow',
  'ingestPriceNotices',
  'createIngredient',
]);
