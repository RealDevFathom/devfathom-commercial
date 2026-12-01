import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  LEGACY_CONTROLLED_CLASS,
  LEGACY_WHITESPACE_RUN,
  isLegacyControlledRow,
  legacyProductNameKey,
} from './legacy-class';

type LegacyRow = { productName: string | null; rawPayload: unknown };
type Db = Pick<ScopedDb, '$queryRaw'>;

/** SQL twin of `normalizeLegacyText`: the same whitespace rule as the code (DEV-925). */
const normalizedText = (column: Prisma.Sql) =>
  Prisma.sql`btrim(regexp_replace(${column}, ${LEGACY_WHITESPACE_RUN}, ' ', 'g'), ' ')`;

/**
 * Database twin of `legacyProductNameKey`: trimmed, inner whitespace collapsed, case-folded.
 * Both sides of every match use it, so `Synthetic  Opioid` and `synthetic opioid` are one name.
 */
const nameKey = (column: Prisma.Sql) => Prisma.sql`lower(${normalizedText(column)})`;

/**
 * The organization-wide lock of staged medicine creation. Staging a file takes it too, so a file
 * staged while an approved creation step runs sees the medicines that step creates, and the step
 * sees the file's rows: neither can miss the other's NARCOTICS row (R32.4).
 */
export function lockStagedMedicineCreation(
  db: Pick<ScopedDb, '$executeRaw'>,
  organizationId: string
) {
  return db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`pharmacy-staged-medicine-create:${organizationId}`}, 0))`;
}

/** True when the staged row `alias` is in the legacy NARCOTICS class (any class header). */
const narcoticsRow = (alias: string) => Prisma.sql`EXISTS (
  SELECT 1
    FROM jsonb_each_text(
      CASE WHEN jsonb_typeof(${Prisma.raw(alias)}."rawPayload") = 'object'
           THEN ${Prisma.raw(alias)}."rawPayload" ELSE '{}'::jsonb END
    ) AS cell(header, value)
   WHERE regexp_replace(lower(cell.header), '[^a-z0-9]', '', 'g') IN ('classname', 'class')
     AND upper(${normalizedText(Prisma.sql`cell.value`)}) = ${LEGACY_CONTROLLED_CLASS})`;

/** True when exactly one medicine of the organization carries this product-name key. */
const onlyMedicineNamed = (organizationId: string, key: Prisma.Sql) => Prisma.sql`(
  SELECT count(*) FROM "pharmacy_medicines" o
   WHERE o."organizationId" = ${organizationId}
     AND ${nameKey(Prisma.sql`o."productName"`)} = ${key}) = 1`;

/**
 * R32.5: the medicines among `medicineIds` that a staged NARCOTICS row resolves to. A row
 * resolves to the medicine its staged link records (created from it, or matched to it by old
 * code or pack), whatever its name. A row with no medicine linked yet resolves by product name
 * only when that name names exactly one medicine: two products of one name (two strengths, say)
 * are told apart by the link, never guessed.
 */
const resolvedMedicineIds = (organizationId: string, medicineIds: Prisma.Sql) => Prisma.sql`
  WITH asked AS (
    SELECT m."id", ${nameKey(Prisma.sql`m."productName"`)} AS "key"
      FROM "pharmacy_medicines" m
     WHERE m."organizationId" = ${organizationId} AND m."id" = ANY(${medicineIds})
  ), narcotics AS (
    SELECT r."id", ${nameKey(Prisma.sql`r."productName"`)} AS "key"
      FROM "pharmacy_migration_rows" r
     WHERE r."organizationId" = ${organizationId}
       AND (
         r."id" IN (
           SELECT l."rowId" FROM "pharmacy_staged_medicine_links" l
            WHERE l."organizationId" = ${organizationId} AND l."medicineId" = ANY(${medicineIds})
         )
         OR ${nameKey(Prisma.sql`r."productName"`)} IN (SELECT asked."key" FROM asked)
       )
       AND ${narcoticsRow('r')}
  )
  SELECT l."medicineId" AS "id"
    FROM "pharmacy_staged_medicine_links" l
    JOIN narcotics n ON n."id" = l."rowId"
   WHERE l."organizationId" = ${organizationId}
     AND l."medicineId" = ANY(${medicineIds})
  UNION
  SELECT asked."id"
    FROM asked
    JOIN narcotics n ON n."key" = asked."key"
   WHERE NOT EXISTS (
           SELECT 1 FROM "pharmacy_staged_medicine_links" l
            WHERE l."organizationId" = ${organizationId}
              AND l."rowId" = n."id"
              AND l."medicineId" IS NOT NULL
         )
     AND ${onlyMedicineNamed(organizationId, Prisma.sql`asked."key"`)}`;

/**
 * DEV-925: true when a person's latest approved catalogue edit of this medicine's controlled
 * flag set it to "not controlled". Approved catalogue edits are retained and immutable, so the
 * correction is remembered and the legacy NARCOTICS class never sets the flag back. Only an
 * approval whose append-only audit record says `controlledReviewed` counts: since DEV-19 every
 * approval needs the catalogue review grant, or the owner with no other reviewer and a fresh
 * PIN. An older approval, made when any administrator could approve, has no mark and is
 * ignored, so the import flags the medicine again.
 */
const correctedNotControlled = (organizationId: string, medicineId: Prisma.Sql) => Prisma.sql`
  COALESCE((
    SELECT e."changes" -> 'controlled' = 'false'::jsonb
      FROM "pharmacy_catalogue_edits" e
     WHERE e."organizationId" = ${organizationId}
       AND e."medicineId" = ${medicineId}
       AND e."status" = 'APPROVED'
       AND e."operation" = 'UPDATE_MEDICINE'
       AND jsonb_typeof(e."changes" -> 'controlled') = 'boolean'
       AND EXISTS (
         SELECT 1
           FROM "audit_logs" a
          WHERE a."organizationId" = ${organizationId}
            AND a."targetType" = 'PharmacyCatalogueEdit'
            AND a."targetId" = e."id"
            AND a."action" IN ('pharmacy.catalogueApproval', 'pharmacy.catalogueSoloOwnerApproval')
            AND a."metadata" ->> 'controlledReviewed' = 'true'
       )
     ORDER BY e."reviewedAt" DESC NULLS LAST, e."createdAt" DESC, e."id" DESC
     LIMIT 1
  ), false)`;

/**
 * DEV-854: applies the legacy NARCOTICS class to catalogue medicines that already exist when a
 * file is staged. The medicine a NARCOTICS-class row names becomes controlled at once, with no
 * review hold. A file's rows are not linked to medicines yet, so a row names a medicine only when
 * its product name names exactly one medicine of the organization (R32.5): two products of one
 * name are flagged when the creation step links the row to one of them, never both by name. The flag only ever tightens: rows outside the class
 * never set or clear anything, and a wrong flag is corrected through the catalogue edit path.
 * A medicine a person has corrected to "not controlled" is left alone (DEV-925); the rows that
 * name it are counted in `skippedCorrectedRows`.
 *
 * Medicines created after staging get the same rule from `applyLegacyControlledToMedicine`.
 */
export async function applyLegacyControlledClass(
  db: Db,
  organizationId: string,
  rows: readonly LegacyRow[]
) {
  const controlledRows = rows.filter((row) => isLegacyControlledRow(row.rawPayload));
  const keys = [
    ...new Set(
      controlledRows
        .map((row) => (row.productName ? legacyProductNameKey(row.productName) : ''))
        .filter(Boolean)
    ),
  ];
  if (!keys.length)
    return {
      controlledRows: controlledRows.length,
      medicineIds: [] as string[],
      skippedCorrectedRows: 0,
    };
  // One statement: flag every matching medicine nobody has corrected, and report the name of
  // each matching medicine a person has corrected (left unflagged).
  const result = await db.$queryRaw<{ id: string; correctedKey?: string | null }[]>`
    WITH matched AS (
      SELECT m."id",
             ${nameKey(Prisma.sql`m."productName"`)} AS "key",
             ${correctedNotControlled(organizationId, Prisma.sql`m."id"`)} AS "corrected"
        FROM "pharmacy_medicines" m
       WHERE m."organizationId" = ${organizationId}
         AND m."controlled" = false
         AND ${nameKey(Prisma.sql`m."productName"`)} = ANY(${keys}::text[])
         AND ${onlyMedicineNamed(organizationId, nameKey(Prisma.sql`m."productName"`))}
    ), flagged AS (
      UPDATE "pharmacy_medicines" p
         SET "controlled" = true, "updatedAt" = CURRENT_TIMESTAMP
        FROM matched
       WHERE p."organizationId" = ${organizationId}
         AND p."id" = matched."id"
         AND p."controlled" = false
         AND NOT matched."corrected"
      RETURNING p."id"
    )
    SELECT flagged."id", NULL::text AS "correctedKey" FROM flagged
    UNION ALL
    SELECT matched."id", matched."key" AS "correctedKey" FROM matched WHERE matched."corrected"`;
  const correctedKeys = new Set(
    result.flatMap((row) => (row.correctedKey ? [row.correctedKey] : []))
  );
  return {
    controlledRows: controlledRows.length,
    medicineIds: result
      .filter((row) => !row.correctedKey)
      .map((row) => row.id)
      .sort(),
    skippedCorrectedRows: controlledRows.filter(
      (row) => row.productName && correctedKeys.has(legacyProductNameKey(row.productName))
    ).length,
  };
}

/**
 * DEV-925: true when a person's latest approved catalogue edit set this medicine to "not
 * controlled". An import (the manual file connector) checks it before writing a class-derived
 * controlled flag onto an existing medicine.
 */
export async function hasControlledCorrection(
  db: Db,
  organizationId: string,
  medicineId: string
): Promise<boolean> {
  const rows = await db.$queryRaw<{ corrected: boolean }[]>`
    SELECT ${correctedNotControlled(organizationId, Prisma.sql`${medicineId}`)} AS "corrected"`;
  return Boolean(rows[0]?.corrected);
}

/**
 * True when this organization has staged a NARCOTICS-class legacy row with this product name.
 * With `medicineId` (the medicine of that name), true only when such a row resolves to that
 * medicine (R32.5: its staged link, or a name no other medicine carries), and false when a person
 * has corrected that medicine to "not controlled".
 */
export async function hasStagedLegacyControlledRow(
  db: Db,
  organizationId: string,
  productName: string,
  medicineId?: string
): Promise<boolean> {
  const key = legacyProductNameKey(productName);
  if (!key) return false;
  // R32.5: with a medicine, the row must resolve to it: linked to it (by any name), or not
  // linked yet and naming it by a product name no other medicine carries.
  const linkedTo = (id: string) => Prisma.sql`EXISTS (
    SELECT 1 FROM "pharmacy_staged_medicine_links" l
     WHERE l."organizationId" = ${organizationId} AND l."rowId" = r."id" AND l."medicineId" = ${id})`;
  const resolvesTo = medicineId
    ? Prisma.sql`OR ${linkedTo(medicineId)})
        AND (${linkedTo(medicineId)} OR (
          NOT EXISTS (
            SELECT 1 FROM "pharmacy_staged_medicine_links" l
             WHERE l."organizationId" = ${organizationId}
               AND l."rowId" = r."id"
               AND l."medicineId" IS NOT NULL
          )
          AND EXISTS (
            SELECT 1 FROM "pharmacy_medicines" m
             WHERE m."organizationId" = ${organizationId}
               AND m."id" = ${medicineId}
               AND ${nameKey(Prisma.sql`m."productName"`)} = ${key}
          )
          AND ${onlyMedicineNamed(organizationId, Prisma.sql`${key}`)}
        ))`
    : Prisma.sql`)`;
  const found = await db.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (
      SELECT 1
        FROM "pharmacy_migration_rows" r
        CROSS JOIN LATERAL jsonb_each_text(
          CASE WHEN jsonb_typeof(r."rawPayload") = 'object' THEN r."rawPayload" ELSE '{}'::jsonb END
        ) AS cell(header, value)
       WHERE r."organizationId" = ${organizationId}
         AND (${nameKey(Prisma.sql`r."productName"`)} = ${key} ${resolvesTo}
         AND regexp_replace(lower(cell.header), '[^a-z0-9]', '', 'g') IN ('classname', 'class')
         AND upper(${normalizedText(Prisma.sql`cell.value`)}) = ${LEGACY_CONTROLLED_CLASS}
    ) ${
      medicineId
        ? Prisma.sql`AND NOT ${correctedNotControlled(organizationId, Prisma.sql`${medicineId}`)}`
        : Prisma.empty
    } AS "found"`;
  return Boolean(found[0]?.found);
}

/**
 * R15.10: true when a staged NARCOTICS-class row resolves to this medicine (its staged link, or a
 * product name no other medicine carries). An import checks it before writing "not controlled":
 * a controlled flag the legacy class set is never lowered by an import.
 */
export async function resolvesToLegacyControlledRow(
  db: Db,
  organizationId: string,
  medicineId: string
): Promise<boolean> {
  const rows = await db.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (${resolvedMedicineIds(organizationId, Prisma.sql`ARRAY[${medicineId}]::text[]`)}) AS "found"`;
  return Boolean(rows[0]?.found);
}

/**
 * DEV-912: the rule of `applyLegacyControlledToMedicine` for many medicines in one statement, so
 * a bulk import reads the organization's staged rows once per chunk instead of once per medicine.
 * A medicine becomes controlled when a staged NARCOTICS-class row of this organization resolves
 * to it: the row is linked to it, or is not linked yet and names it by a product name no other
 * medicine carries (R32.5). It never clears the flag and leaves alone a medicine a person has
 * corrected to "not controlled" (DEV-925; a brand-new medicine has no such correction, a matched
 * one may). Returns the ids it set, sorted.
 */
export async function applyLegacyControlledToMedicines(
  db: Db,
  organizationId: string,
  medicines: readonly { id: string; productName?: string | null; controlled?: boolean | null }[]
): Promise<string[]> {
  // R32.5: the medicine a NARCOTICS row resolves to (its staged link, or a product name no other
  // medicine carries), never every medicine of that name.
  const ids = [
    ...new Set(
      medicines.flatMap((medicine) =>
        medicine.controlled || !medicine.productName ? [] : [medicine.id]
      )
    ),
  ];
  if (!ids.length) return [];
  const flagged = await db.$queryRaw<{ id: string }[]>`
    UPDATE "pharmacy_medicines" p
       SET "controlled" = true, "updatedAt" = CURRENT_TIMESTAMP
     WHERE p."organizationId" = ${organizationId}
       AND p."id" IN (${resolvedMedicineIds(organizationId, Prisma.sql`${ids}::text[]`)})
       AND p."controlled" = false
       AND NOT ${correctedNotControlled(organizationId, Prisma.sql`p."id"`)}
    RETURNING p."id"`;
  return flagged.map((row) => row.id).sort();
}

/**
 * DEV-854: the shared rule for a medicine created or matched by any import AFTER its legacy file
 * was staged (the manual reference import today, a "create products from staged rows" step later).
 * Call it in the same transaction, right after the medicine is created or updated. When a staged
 * NARCOTICS-class legacy row resolves to the medicine (`hasStagedLegacyControlledRow`), it becomes
 * controlled at once, with no review hold. It never clears the flag, and it leaves alone a
 * medicine a person has corrected to "not controlled" (DEV-925). Returns whether it set it.
 */
export async function applyLegacyControlledToMedicine(
  db: Db & Pick<ScopedDb, 'medicine'>,
  organizationId: string,
  medicine: { id: string; productName?: string | null; controlled?: boolean | null }
): Promise<boolean> {
  if (medicine.controlled || !medicine.productName) return false;
  if (!(await hasStagedLegacyControlledRow(db, organizationId, medicine.productName, medicine.id)))
    return false;
  await db.medicine.update({ where: { id: medicine.id }, data: { controlled: true } });
  return true;
}
