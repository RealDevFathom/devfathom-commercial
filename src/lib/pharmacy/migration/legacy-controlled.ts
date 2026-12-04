import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  LEGACY_CONTROLLED_CLASS,
  LEGACY_WHITESPACE_RUN,
  isLegacyControlledRow,
  legacyProductNameKey,
} from './legacy-class';

type LegacyRow = {
  packLabel?: string | null;
  sourceKey?: string;
  productName: string | null;
  rawPayload: unknown;
};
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

// A draft can carry strength as provenance before it has published strength components.
const catalogueStrength = Prisma.sql`COALESCE((
  SELECT p."assertedValue" ->> 'value' FROM "pharmacy_medicine_provenance" p
   WHERE p."organizationId" = m."organizationId" AND p."medicineId" = m.id
     AND p.field = 'strength' AND p.status IN ('ACCEPTED', 'CORRECTED', 'UNREVIEWED')
     AND NOT EXISTS (SELECT 1 FROM "pharmacy_medicine_provenance" newer
                      WHERE newer."organizationId" = p."organizationId" AND newer."supersedesId" = p.id)
   ORDER BY p."createdAt" DESC, p.id DESC LIMIT 1
), (
  SELECT string_agg(trim_scale(s.value)::text || s.unit, '+' ORDER BY s.id)
    FROM "pharmacy_medicine_strength_components" s
   WHERE s."organizationId" = m."organizationId" AND s."medicineId" = m.id
))`;

const strengthKey = (value: Prisma.Sql) =>
  Prisma.sql`lower(regexp_replace(${value}, ${LEGACY_WHITESPACE_RUN}, '', 'g'))`;

/** Resolve each row independently. An unrelated link cannot suppress an unlinked row. */
function medicineMatches(organizationId: string, rows: Prisma.Sql) {
  return Prisma.sql`
    WITH narcotics AS (${rows}), unlinked AS (
      SELECT n.*, identity.registration, coalesce(identity.strength, n."packLabel") AS strength
        FROM narcotics n
        LEFT JOIN "pharmacy_staged_medicine_links" l
          ON l."organizationId" = ${organizationId} AND l."sourceKey" = n."sourceKey"
        LEFT JOIN LATERAL (
          SELECT max(value) FILTER (WHERE field = 'registration') AS registration,
                 max(value) FILTER (WHERE field = 'strength') AS strength
            FROM (
              SELECT field, min(value) AS value FROM (
                SELECT CASE
                         WHEN header IN ('drapregistrationnumber','registrationnumber','registrationno','regno','registration') THEN 'registration'
                         WHEN header IN ('strength','potency') THEN 'strength'
                       END AS field, ${nameKey(Prisma.sql`value`)} AS value
                  FROM (SELECT regexp_replace(lower(key), '[^a-z0-9]', '', 'g') AS header, value
                          FROM jsonb_each_text(CASE WHEN jsonb_typeof(n."rawPayload") = 'object'
                                                    THEN n."rawPayload" ELSE '{}'::jsonb END)) cells
              ) fields WHERE field IS NOT NULL AND value <> ''
              GROUP BY field HAVING count(DISTINCT value) = 1
            ) unique_fields
        ) identity ON true
       WHERE l."medicineId" IS NULL
    ), registered AS (
      SELECT n.id AS "rowId", m.id
        FROM unlinked n JOIN "pharmacy_medicines" m
          ON m."organizationId" = ${organizationId}
         AND ${nameKey(Prisma.sql`m."drapRegistrationNumber"`)} = ${nameKey(Prisma.sql`n.registration`)}
       WHERE nullif(btrim(n.registration), '') IS NOT NULL AND nullif(btrim(n.strength), '') IS NOT NULL
         AND ${strengthKey(catalogueStrength)} = ${strengthKey(Prisma.sql`n.strength`)}
    ), candidates AS (
      SELECT n.id AS "rowId", l."medicineId" AS id
        FROM narcotics n JOIN "pharmacy_staged_medicine_links" l
          ON l."organizationId" = ${organizationId} AND l."sourceKey" = n."sourceKey"
       WHERE l."medicineId" IS NOT NULL
      UNION ALL SELECT "rowId", id FROM registered
      UNION ALL
      SELECT n.id AS "rowId", m.id
        FROM unlinked n JOIN "pharmacy_medicines" m
          ON m."organizationId" = ${organizationId} AND ${nameKey(Prisma.sql`m."productName"`)} = n.key
       WHERE n.key <> '' AND NOT EXISTS (SELECT 1 FROM registered r WHERE r."rowId" = n.id)
    )
    SELECT "rowId", id, count(*) OVER (PARTITION BY "rowId") > 1 AS ambiguous FROM candidates`;
}

const stagedNarcotics = (organizationId: string) => Prisma.sql`
  SELECT r.id, r."sourceKey", ${nameKey(Prisma.sql`r."productName"`)} AS key, r."packLabel", r."rawPayload"
    FROM "pharmacy_migration_rows" r
   WHERE r."organizationId" = ${organizationId} AND ${narcoticsRow('r')}`;

const resolvedMedicineIds = (organizationId: string, medicineIds: Prisma.Sql) => Prisma.sql`
  SELECT DISTINCT resolved.id
    FROM (${medicineMatches(organizationId, stagedNarcotics(organizationId))}) resolved
   WHERE resolved.id = ANY(${medicineIds})`;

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

/** Apply the class immediately and report all ambiguous candidates for pharmacist review. */
export async function applyLegacyControlledClass(
  db: Db,
  organizationId: string,
  rows: readonly LegacyRow[]
) {
  const controlledRows = rows.filter((row) => isLegacyControlledRow(row.rawPayload));
  const inputs = controlledRows.map((row, index) => ({
    id: String(index),
    key: legacyProductNameKey(row.productName ?? ''),
    sourceKey: row.sourceKey,
    packLabel: row.packLabel,
    rawPayload: row.rawPayload,
  }));
  const summary = {
    controlledRows: controlledRows.length,
    medicineIds: [] as string[],
    skippedCorrectedRows: 0,
    reviewNames: [] as string[],
  };
  if (!inputs.length) return summary;
  const inputRows = Prisma.sql`SELECT * FROM jsonb_to_recordset(${JSON.stringify(inputs)}::jsonb)
    AS n(id text, key text, "sourceKey" text, "packLabel" text, "rawPayload" jsonb)`;
  const matches = await db.$queryRaw<
    {
      id: string;
      productName: string;
      flagged: boolean;
      ambiguous: boolean;
      correctedRows: string[];
    }[]
  >`
    WITH candidates AS (${medicineMatches(organizationId, inputRows)}), matched AS (
      SELECT m.id, m."productName", bool_or(c.ambiguous) AS ambiguous,
             array_agg(c."rowId") AS "rowIds",
             NOT m.controlled AND ${correctedNotControlled(organizationId, Prisma.sql`m.id`)} AS corrected
        FROM candidates c JOIN "pharmacy_medicines" m ON m.id = c.id
       WHERE m."organizationId" = ${organizationId} GROUP BY m.id
    ), flagged AS (
      UPDATE "pharmacy_medicines" p SET "controlled" = true, "updatedAt" = CURRENT_TIMESTAMP
        FROM matched
       WHERE p."organizationId" = ${organizationId} AND p.id = matched.id
         AND p."controlled" = false AND NOT matched.corrected
      RETURNING p.id
    )
    SELECT matched.id, matched."productName", flagged.id IS NOT NULL AS flagged,
           matched.ambiguous AND NOT matched.corrected AS ambiguous,
           CASE WHEN matched.corrected THEN matched."rowIds" ELSE ARRAY[]::text[] END AS "correctedRows"
      FROM matched LEFT JOIN flagged ON matched.id = flagged.id
     ORDER BY matched."productName", matched.id`;
  return {
    controlledRows: controlledRows.length,
    medicineIds: matches
      .filter((m) => m.flagged)
      .map((m) => m.id)
      .sort(),
    skippedCorrectedRows: new Set(matches.flatMap((m) => m.correctedRows)).size,
    reviewNames: matches.filter((m) => m.ambiguous).map((m) => m.productName),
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

/** Check the resolved catalogue identity, or the staged name alone when no medicine is supplied. */
export async function hasStagedLegacyControlledRow(
  db: Db,
  organizationId: string,
  productName: string,
  medicineId?: string
): Promise<boolean> {
  const match = medicineId
    ? Prisma.sql`EXISTS (${resolvedMedicineIds(organizationId, Prisma.sql`ARRAY[${medicineId}]::text[]`)})
        AND NOT ${correctedNotControlled(organizationId, Prisma.sql`${medicineId}`)}`
    : Prisma.sql`EXISTS (SELECT 1 FROM (${stagedNarcotics(organizationId)}) n
                         WHERE n.key <> '' AND n.key = ${legacyProductNameKey(productName)})`;
  const found = await db.$queryRaw<{ found: boolean }[]>`SELECT ${match} AS found`;
  return Boolean(found[0]?.found);
}

/**
 * R15.10: true when a staged NARCOTICS-class row resolves to this medicine (its staged link, or the
 * registration/strength or fallback name candidates). An import checks it before writing "not controlled":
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
 * to it: through its link, registration and strength, or fallback name. It never clears the flag and leaves alone a medicine a person has
 * corrected to "not controlled" (DEV-925; a brand-new medicine has no such correction, a matched
 * one may). Returns the ids it set, sorted.
 */
export async function applyLegacyControlledToMedicines(
  db: Db,
  organizationId: string,
  medicines: readonly { id: string; productName?: string | null; controlled?: boolean | null }[]
): Promise<string[]> {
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
