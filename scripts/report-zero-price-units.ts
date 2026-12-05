/**
 * Read-only report: price rules and received lots with a sale unit that would price to zero.
 *
 * The counter marks such a unit "not sellable" instead of selling it for nothing. This lists
 * them so the owner can correct the printed MRP or the rounding increment. It writes nothing.
 *
 *   bunx tsx --conditions=react-server scripts/report-zero-price-units.ts <organisation id>
 *
 * Money is integer paisa. Reads run through the tenant-scoped client, so only the named
 * organisation's rows are visible.
 */
import 'dotenv/config';

import {
  markUnsellableSaleUnits,
  packLevelCanonicalUnits,
  saleUnitOptions,
  type PackLevelNode,
} from '../src/lib/pharmacy/counter-pricing';
import { mrpRoundingIncrementForLot } from '../src/lib/pharmacy/medicine';
import { withTenantDb } from '../src/lib/tenancy/scoped-db';

const PAGE = 500;

type Finding = { source: 'RULE' | 'LOT'; id: string; detail: string; units: string };

function zeroUnits(
  levels: readonly PackLevelNode[],
  packLevelId: string,
  unitsPerPack: number,
  printedMrpMinor: number,
  roundingIncrementMinor: number
): string[] {
  try {
    return markUnsellableSaleUnits(
      saleUnitOptions({ packLevels: levels, rootPackLevelId: packLevelId, unitsPerPack }),
      { printedMrpMinor, unitsPerPack, roundingIncrementMinor }
    )
      .filter((option) => option.notSellableReason)
      .map((option) => `${option.levelLabel} (${option.canonicalUnitsPerSaleUnit} units)`);
  } catch {
    return [];
  }
}

async function main() {
  const organizationId = process.argv[2];
  if (!organizationId) {
    console.error('Usage: report-zero-price-units.ts <organisation id>');
    process.exitCode = 1;
    return;
  }
  const at = new Date();
  const findings = await withTenantDb(organizationId, async (db) => {
    const found: Finding[] = [];
    const levelsOf = new Map<string, PackLevelNode[]>();
    const levelRows = await db.packLevel.findMany({
      select: {
        id: true,
        level: true,
        parentPackLevelId: true,
        unitsPerParent: true,
        presentationId: true,
        effectiveFrom: true,
        effectiveTo: true,
      },
    });
    const presentationOf = new Map(levelRows.map((row) => [row.id, row.presentationId]));
    for (const row of levelRows)
      levelsOf.set(row.presentationId, [
        ...(levelsOf.get(row.presentationId) ?? []),
        {
          id: row.id,
          level: row.level,
          parentPackLevelId: row.parentPackLevelId,
          unitsPerParent: row.unitsPerParent,
        },
      ]);
    const dated = levelRows.map((row) => ({
      id: row.id,
      level: row.level,
      parentPackLevelId: row.parentPackLevelId,
      unitsPerParent: row.unitsPerParent,
      effectiveFrom: row.effectiveFrom,
      effectiveTo: row.effectiveTo,
    }));

    const rules = await db.medicinePackMrp.findMany({
      select: {
        id: true,
        packLevelId: true,
        batchReference: true,
        printedMrpMinor: true,
        roundingIncrementMinor: true,
      },
      orderBy: { id: 'asc' },
    });
    for (const rule of rules) {
      const presentationId = presentationOf.get(rule.packLevelId);
      const units = packLevelCanonicalUnits({
        packLevels: dated,
        packLevelId: rule.packLevelId,
        at,
      })[0];
      if (!presentationId || !units) continue;
      const bad = zeroUnits(
        levelsOf.get(presentationId) ?? [],
        rule.packLevelId,
        units,
        rule.printedMrpMinor,
        rule.roundingIncrementMinor
      );
      if (bad.length)
        found.push({
          source: 'RULE',
          id: rule.id,
          detail: `batch ${rule.batchReference}, MRP ${rule.printedMrpMinor}, rounding ${rule.roundingIncrementMinor}, pack of ${units}`,
          units: bad.join('; '),
        });
    }

    for (let cursor: string | undefined; ;) {
      const lots = await db.pharmacyInventoryLot.findMany({
        take: PAGE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        orderBy: { id: 'asc' },
        select: {
          id: true,
          packLevelId: true,
          unitsPerPack: true,
          printedMrpMinor: true,
          batch: { select: { batchNumber: true } },
        },
      });
      for (const lot of lots) {
        const presentationId = presentationOf.get(lot.packLevelId);
        if (!presentationId) continue;
        const increment = mrpRoundingIncrementForLot(rules, {
          packLevelId: lot.packLevelId,
          batchNumber: lot.batch.batchNumber,
        });
        const bad = zeroUnits(
          levelsOf.get(presentationId) ?? [],
          lot.packLevelId,
          lot.unitsPerPack,
          lot.printedMrpMinor,
          increment
        );
        if (bad.length)
          found.push({
            source: 'LOT',
            id: lot.id,
            detail: `batch ${lot.batch.batchNumber ?? 'not recorded'}, MRP ${lot.printedMrpMinor}, rounding ${increment}, pack of ${lot.unitsPerPack}`,
            units: bad.join('; '),
          });
      }
      if (lots.length < PAGE) break;
      cursor = lots[lots.length - 1]!.id;
    }
    return found;
  });

  if (findings.length === 0) {
    console.log('No price rule or lot has a sale unit that would price to zero.');
    return;
  }
  console.log(`${findings.length} price rule(s) or lot(s) with a sale unit priced at zero:`);
  for (const finding of findings)
    console.log(`${finding.source}\t${finding.id}\t${finding.detail}\tunits: ${finding.units}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
