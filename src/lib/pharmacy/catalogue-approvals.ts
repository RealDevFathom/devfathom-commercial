import 'server-only';

import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { Prisma } from '@/generated/prisma/client';
import { lockStockRowsFrom } from './stock-lock-order';
import { PharmacyProductClassError, validateRetailFields } from './product-class';
import { isSoloPharmacyOwner } from './solo-owner';
import { verifyOwnerExportPin } from './owner-data-export-pin';
import { approvalSecretKindFor } from '@/lib/approval-authenticator';
import { NO_PIN_SET_MESSAGE } from './own-pin-policy';
import { actorIsPharmacyOwner } from './procurement-access';
import { can, subjectFromSession, ACTIVE_STATUSES } from '@/lib/abac';
import type { AuthzDb } from '@/lib/authz';

const storageTemperature = z.number().finite().min(-100).max(100).optional();
const nullableText = (max: number) => z.string().trim().max(max).nullable().optional();
// Neither product family nor saleability can be changed here. Publication retains
// its registration, strength, presentation and reviewed-provenance requirements.
export const catalogueChanges = z
  .object({
    productName: z.string().trim().min(1).max(300).optional(),
    wholePackOnly: z.boolean().optional(),
    brandName: nullableText(300),
    manufacturer: nullableText(300),
    marketingAuthorizationHolder: nullableText(300),
    drapRegistrationNumber: nullableText(100),
    drapRegistrationStatus: nullableText(100),
    rx: z.boolean().optional(),
    otc: z.boolean().optional(),
    restricted: z.boolean().optional(),
    controlled: z.boolean().optional(),
    highAlert: z.boolean().optional(),
    lasa: z.boolean().optional(),
    coldChain: z.boolean().optional(),
    minimumStorageTemperatureC: storageTemperature,
    maximumStorageTemperatureC: storageTemperature,
    retailPriceMinor: z.number().int().positive().max(2147483647).nullable().optional(),
    retailCategory: nullableText(200),
  })
  .strict()
  .refine(
    (value) => Object.values(value).some((field) => field !== undefined),
    'Supply at least one catalog edit.'
  )
  .refine(
    ({ minimumStorageTemperatureC: minimum, maximumStorageTemperatureC: maximum }) =>
      (minimum === undefined && maximum === undefined) ||
      (minimum !== undefined && maximum !== undefined && minimum <= maximum),
    'Supply both labelled temperatures. The minimum must be at or below the maximum.'
  );

type Scope = {
  organizationId: string;
  actorId: string;
  actorOrganizationId?: string | null;
};

/** The reason recorded on an owner's PIN approval when nobody else can review. */
export const NO_OTHER_REVIEWER = 'no other reviewer';

/**
 * DEV-19 solo-pharmacy rule for catalogue edits: a live pharmacy owner (owner
 * authority, no DENY) in an organization where no OTHER active member holds
 * pharmacy:catalogue-review. Evaluated at approval time: once another active
 * reviewer exists, a different reviewer is required again; when that reviewer is
 * deactivated, the owner may approve with a fresh PIN once more.
 */
export async function isOwnerWithoutOtherReviewer(
  db: ScopedDb,
  scope: Scope,
  /**
   * Self-approval: another active owner (no DENY) also counts as a reviewer, so an
   * owner cannot approve their own edit while a second owner exists. Approving
   * someone else's edit counts only holders of the review grant, so two owners
   * can always approve each other's edits.
   */
  options: { countOtherOwners?: boolean } = {}
): Promise<boolean> {
  if (scope.actorOrganizationId !== scope.organizationId) return false;
  if (!(await actorIsPharmacyOwner(db, scope.organizationId, scope.actorId))) return false;
  const others = await db.user.findMany({
    where: {
      organizationId: scope.organizationId,
      id: { not: scope.actorId },
      status: { in: [...ACTIVE_STATUSES] as Array<'ACTIVE' | 'ON_LEAVE'> },
    },
    select: { id: true, role: true, department: true, status: true },
  });
  for (const member of others) {
    if (
      await can(subjectFromSession(member), 'pharmacy:catalogue-review', undefined, {
        db: db as unknown as AuthzDb,
        source: 'TRPC',
      })
    )
      return false;
    if (
      options.countOtherOwners &&
      (await actorIsPharmacyOwner(db, scope.organizationId, member.id))
    )
      return false;
  }
  return true;
}

export async function requireIndependentCatalogueReviewer(
  db: ScopedDb,
  scope: Scope,
  editorIds: Array<string | null>,
  soloPin?: string,
  options: {
    /** Catalogue edits: an owner with no other active reviewer counts as solo. */
    ownerWithoutOtherReviewer?: boolean;
    /** The approver submitted the edit; another active owner then counts as a reviewer. */
    selfApproval?: boolean;
  } = {}
): Promise<boolean> {
  if (!editorIds.includes(scope.actorId)) return false;
  // Started only when needed: a refusal must not leave a query running after the
  // transaction it belongs to has rolled back.
  const eligible = () =>
    options.ownerWithoutOtherReviewer
      ? isOwnerWithoutOtherReviewer(db, scope, {
          countOtherOwners: options.selfApproval ?? true,
        })
      : isSoloPharmacyOwner(db, {
          organizationId: scope.organizationId,
          actorId: scope.actorId,
          actorOrganizationId: scope.actorOrganizationId,
        });
  // DEV-961: the refusals name what the owner's own approval takes in this organization: the
  // current code from their authenticator app while the setting is on, their PIN while it is off.
  // Wording only: a refusal stays a refusal even when the setting cannot be read.
  const secretKind = () =>
    approvalSecretKindFor(db, scope.organizationId).catch(() => 'CODE' as const);
  if (!soloPin || !(await eligible())) {
    const own =
      (await secretKind()) === 'CODE'
        ? 'the current code from their authenticator app'
        : 'their own fresh PIN';
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: options.ownerWithoutOtherReviewer
        ? `Another reviewer must approve this edit. When nobody else can review, the owner may enter ${own}.`
        : `Another reviewer must approve this edit. A solo owner may enter ${own}.`,
    });
  }
  // A separate transaction commits failed guesses and their durable lockout.
  const verified = await verifyOwnerExportPin({
    organizationId: scope.organizationId,
    userId: scope.actorId,
    pin: soloPin,
  });
  if (verified !== 'OK') {
    // DEV-931: an owner who has not created a PIN yet is sent to "Your PIN" (the PIN credential
    // carries the lockout in both modes). DEV-976: a lock says so, rather than reading as a
    // wrong entry.
    if (verified === 'NO_PIN')
      throw new TRPCError({ code: 'FORBIDDEN', message: NO_PIN_SET_MESSAGE });
    const code = (await secretKind()) === 'CODE';
    throw new TRPCError({
      code: 'FORBIDDEN',
      message:
        verified === 'LOCKED'
          ? code
            ? 'Your approvals are locked after too many wrong tries. Wait and try again.'
            : 'Your PIN is locked after too many wrong tries. Wait and try again.'
          : code
            ? 'That approval code is not right or was already used. Enter the current code from your authenticator app.'
            : 'Fresh owner PIN verification failed.',
    });
  }
  return true;
}

export async function recordCatalogueApproval(
  db: ScopedDb,
  scope: Scope,
  targetId: string,
  solo: boolean,
  targetType = 'PharmacyCatalogueEdit',
  reason?: string,
  controlledReviewed = false
) {
  await db.auditLog.create({
    data: {
      organizationId: scope.organizationId,
      actorId: scope.actorId,
      actorType: 'USER',
      source: 'TRPC',
      category: 'PHARMACY_CATALOGUE',
      operation: 'UPDATE',
      action: solo ? 'pharmacy.catalogueSoloOwnerApproval' : 'pharmacy.catalogueApproval',
      targetType,
      targetId,
      // DEV-925: `controlledReviewed` marks an approved controlled-flag change, made by a holder
      // of the catalogue review grant or by the owner with no other reviewer, with a fresh PIN.
      metadata: {
        soloOwner: solo,
        pinVerified: solo,
        ...(reason ? { reason } : {}),
        ...(controlledReviewed ? { controlledReviewed: true } : {}),
      },
    },
  });
}

function validatedChanges(
  medicine: {
    productFamily: string;
    saleable: boolean;
    drapRegistrationNumber: string | null;
  },
  raw: unknown
) {
  const parsed = catalogueChanges.safeParse(raw);
  // Report an out-of-range or unknown field as a validation error, not a server fault.
  if (!parsed.success)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: parsed.error.issues[0]?.message ?? 'Invalid catalog edit.',
    });
  const changes = parsed.data;
  try {
    const retail = validateRetailFields({
      productFamily: medicine.productFamily,
      retailPriceMinor: changes.retailPriceMinor,
      retailCategory: changes.retailCategory,
    });
    if ('retailCategory' in changes) changes.retailCategory = retail.retailCategory;
  } catch (error) {
    if (error instanceof PharmacyProductClassError)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Invalid retail details for this product.',
      });
    throw error;
  }
  if (
    medicine.saleable &&
    medicine.productFamily !== 'FRONT_SHOP' &&
    'drapRegistrationNumber' in changes &&
    !changes.drapRegistrationNumber?.trim()
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'A published medicine requires its registration.',
    });
  return changes;
}

export const STALE_EDIT_MESSAGE =
  'This edit is out of date: the catalog item changed after it was submitted. Reject it and submit a new edit.';

/**
 * Pending edits, each marked `stale` when the item has changed since the edit was
 * submitted (for example because another edit on it was approved). A stale edit
 * can only be rejected; approving it is refused on the server.
 */
export const pendingCatalogueEdits = { status: 'PENDING' } as const;
export async function listPendingCatalogueEdits(db: ScopedDb) {
  const edits = await db.pharmacyCatalogueEdit.findMany({
    where: pendingCatalogueEdits,
    include: {
      medicine: { select: { productName: true, updatedAt: true } },
      editor: { select: { name: true } },
    },
    orderBy: { createdAt: 'asc' },
    take: 250,
  });
  // Pack, barcode and printed-MRP commands carry only record ids. Resolve them to
  // the pack and presentation a reviewer can recognise before approving.
  const commands = edits.map((edit) => commandIds(edit.operation, edit.changes));
  const packIds = [...new Set(commands.flatMap((ids) => ids.packs))];
  const presentationIds = [...new Set(commands.flatMap((ids) => ids.presentations))];
  const branchIds = [...new Set(commands.flatMap((ids) => ids.branches))];
  const [packs, presentations, branches] = await Promise.all([
    packIds.length
      ? db.packLevel.findMany({
          where: { id: { in: packIds } },
          include: { presentation: { select: { presentation: true } } },
        })
      : [],
    presentationIds.length
      ? db.presentation.findMany({ where: { id: { in: presentationIds } } })
      : [],
    branchIds.length
      ? db.pharmacyBranch.findMany({
          where: { id: { in: branchIds } },
          select: { id: true, name: true },
        })
      : [],
  ]);
  const packLabel = new Map(
    packs.map((pack) => [
      pack.id,
      `${pack.level} (${pack.unitsPerParent} per pack), ${pack.presentation.presentation}`,
    ])
  );
  const presentationLabel = new Map(presentations.map((item) => [item.id, item.presentation]));
  const branchLabel = new Map(branches.map((item) => [item.id, item.name]));
  return edits.map(({ medicine, ...edit }, index) => ({
    ...edit,
    // A new ingredient belongs to no medicine yet, so it cannot go out of date.
    medicine: {
      productName:
        medicine?.productName ??
        (edit.operation === 'createStagedMedicines'
          ? 'New medicines from an imported file'
          : 'New ingredient'),
    },
    stale: medicine ? medicine.updatedAt.getTime() !== edit.expectedUpdatedAt.getTime() : false,
    targets: [
      ...commands[index]!.presentations.map((id) => ({
        label: 'Presentation',
        value: presentationLabel.get(id) ?? 'Presentation not found',
      })),
      ...commands[index]!.packs.map((id) => ({
        label: 'Pack',
        value: packLabel.get(id) ?? 'Pack not found',
      })),
      // DEV-923: a pack price applies to one branch (an override) or to every branch.
      ...(edit.operation === 'setPackPrice'
        ? [
            {
              label: 'Applies to',
              value: commands[index]!.branches.length
                ? `${branchLabel.get(commands[index]!.branches[0]!) ?? 'Branch not found'} only`
                : 'All branches',
            },
          ]
        : []),
    ],
  }));
}

export function commandIds(operation: string | undefined, changes: unknown) {
  const input =
    operation && operation !== 'UPDATE_MEDICINE' && changes && typeof changes === 'object'
      ? (changes as { json?: Record<string, unknown> }).json
      : undefined;
  const text = (value: unknown) => (typeof value === 'string' && value ? [value] : []);
  if (!input)
    return { packs: [] as string[], presentations: [] as string[], branches: [] as string[] };
  return {
    presentations: text(input.presentationId),
    branches: text(input.branchId),
    packs: [
      // revisePackLevel identifies the pack it revises by `id`.
      ...text(operation === 'revisePackLevel' ? input.id : undefined),
      ...text(input.packLevelId),
      ...text(input.parentPackLevelId),
    ],
  };
}

export async function submitCatalogueEdit(
  db: ScopedDb,
  scope: Scope,
  medicineId: string,
  rawChanges: unknown,
  options: { reusePendingWarehouseTemperatures?: boolean } = {}
) {
  return db.$transaction(async (tx) => {
    // Warehouse scan retries take the request lock before the medicine row lock.
    if (options.reusePendingWarehouseTemperatures) {
      const key = JSON.stringify([
        'warehouse-product-temperatures',
        scope.organizationId,
        scope.actorId,
        medicineId,
      ]);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    }
    // Serialize proposals for the same item so simultaneous retries cannot
    // both see an empty queue. Never reuse another editor's request.
    await lockStockRowsFrom(
      tx,
      scope.organizationId,
      Prisma.sql`SELECT ${medicineId}::text AS "medicineId"`,
      { medicine: 'update' }
    );
    const medicine = await tx.medicine.findFirst({
      where: { id: medicineId, organizationId: scope.organizationId },
    });
    if (!medicine)
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Catalog item not found.',
      });
    const changes = validatedChanges(medicine, rawChanges) as Prisma.InputJsonObject;
    const target = { medicineId, editorId: scope.actorId, expectedUpdatedAt: medicine.updatedAt };
    const pending = await tx.pharmacyCatalogueEdit.findFirst({
      where: {
        ...target,
        organizationId: scope.organizationId,
        operation: 'UPDATE_MEDICINE',
        status: 'PENDING',
        changes: { equals: changes },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (pending) return pending;
    return tx.pharmacyCatalogueEdit.create({ data: { ...target, changes } });
  });
}

/** True when an UPDATE_MEDICINE edit changes the controlled flag. */
function changesControlled(operation: string, changes: Prisma.JsonValue): boolean {
  return (
    operation === 'UPDATE_MEDICINE' &&
    !!changes &&
    typeof changes === 'object' &&
    !Array.isArray(changes) &&
    changes.controlled !== undefined
  );
}

export async function decideCatalogueEdit(
  db: ScopedDb,
  scope: Scope,
  input: { editId: string; decision: 'APPROVE' | 'REJECT'; soloPin?: string },
  applyCommand?: (
    tx: ScopedDb,
    operation: string,
    payload: Prisma.JsonValue,
    proposerId: string
  ) => Promise<unknown>,
  options: {
    /**
     * DEV-19: the actor decides as the owner with no other reviewer rather than
     * through the review grant. Every approval then needs their fresh PIN and the
     * owner audit, whoever submitted the edit.
     */
    soloOwnerAuthority?: boolean;
    /** DEV-19: an owner with no other active reviewer may self-approve with a PIN. */
    ownerWithoutOtherReviewer?: boolean;
    authorizeProposal?: (
      tx: ScopedDb,
      operation: string,
      changes: Prisma.JsonValue
    ) => Promise<void>;
  } = {}
) {
  return db.$transaction(async (tx) => {
    const scoped = tx as ScopedDb;
    const proposal = await tx.pharmacyCatalogueEdit.findFirst({
      where: { id: input.editId },
    });
    if (!proposal)
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Catalog edit not found.',
      });
    if (proposal.status !== 'PENDING')
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Catalog edit already reviewed.',
      });
    const solo =
      input.decision === 'APPROVE' &&
      (await requireIndependentCatalogueReviewer(
        scoped,
        scope,
        // Naming the actor as an editor routes a solo-owner approval through the
        // solo-owner and fresh-PIN checks even when someone else submitted it.
        options.soloOwnerAuthority ? [scope.actorId] : [proposal.editorId],
        input.soloPin,
        {
          ownerWithoutOtherReviewer: options.ownerWithoutOtherReviewer,
          selfApproval: proposal.editorId === scope.actorId,
        }
      ));
    await options.authorizeProposal?.(scoped, proposal.operation, proposal.changes);
    const approvalReason =
      solo && options.ownerWithoutOtherReviewer ? NO_OTHER_REVIEWER : undefined;
    const at = new Date();
    if (solo)
      await tx.$queryRaw`SELECT set_config('app.pharmacy_catalogue_solo_pin_user_id', ${scope.actorId}, true)`;
    // Claim before applying, so simultaneous decisions cannot both publish. All
    // writes, including audit, roll back together if the item has changed.
    const claimed = await tx.pharmacyCatalogueEdit.updateMany({
      where: { id: proposal.id, status: 'PENDING' },
      data: {
        status: input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
        reviewerId: scope.actorId,
        reviewedAt: at,
        soloPinVerifiedAt: solo ? at : null,
      },
    });
    if (claimed.count !== 1)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Catalog edit already reviewed.',
      });
    let staleEdits = 0;
    const medicineId = proposal.medicineId;
    if (input.decision === 'APPROVE' && medicineId === null) {
      // DEV-19: a queued new ingredient names no medicine, nor does a staged file's bulk
      // creation (DEV-912); only those commands may.
      if (
        !['createIngredient', 'createStagedMedicines'].includes(proposal.operation) ||
        !applyCommand
      )
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Unsupported catalog edit.',
        });
      await applyCommand(scoped, proposal.operation, proposal.changes, proposal.editorId);
      await recordCatalogueApproval(
        scoped,
        scope,
        proposal.id,
        solo,
        'PharmacyCatalogueEdit',
        approvalReason
      );
    } else if (input.decision === 'APPROVE' && medicineId !== null) {
      const medicine = await tx.medicine.findFirst({
        where: { id: medicineId },
      });
      if (!medicine)
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Catalog item not found.',
        });
      const changes =
        proposal.operation === 'UPDATE_MEDICINE'
          ? validatedChanges(medicine, proposal.changes)
          : {};
      const updatedAt = new Date(Math.max(at.getTime(), proposal.expectedUpdatedAt.getTime() + 1));
      const updated = await tx.medicine.updateMany({
        where: { id: medicine.id, updatedAt: proposal.expectedUpdatedAt },
        data: { ...changes, updatedAt },
      });
      if (updated.count !== 1)
        throw new TRPCError({
          code: 'CONFLICT',
          message: STALE_EDIT_MESSAGE,
        });
      if (proposal.operation !== 'UPDATE_MEDICINE') {
        if (!applyCommand)
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Unsupported catalog edit.',
          });
        await applyCommand(scoped, proposal.operation, proposal.changes, proposal.editorId);
      }
      await recordCatalogueApproval(
        scoped,
        scope,
        proposal.id,
        solo,
        'PharmacyCatalogueEdit',
        approvalReason,
        changesControlled(proposal.operation, proposal.changes)
      );
      // Every other pending edit on this item was submitted against the version
      // this approval just replaced, so none of them can be approved any more.
      staleEdits = await tx.pharmacyCatalogueEdit.count({
        where: { medicineId: medicine.id, status: 'PENDING', id: { not: proposal.id } },
      });
    }
    return {
      id: proposal.id,
      status: input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
      staleEdits,
    };
  });
}
