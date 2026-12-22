import type { MedicineOption } from './types';

// Carry the effective conversion in the native form value, including for packs
// found after the page loaded. Mutations still validate every pack and quantity.
export function packOptions(medicines: readonly MedicineOption[]) {
  return medicines.flatMap((medicine) =>
    medicine.packs.map((pack) => ({
      brandName: medicine.brandName,
      productName: medicine.productName,
      packLabel: `${pack.level} (${pack.conversionLabel})`,
      value: `${medicine.id}|${pack.packLevelId}|${pack.canonicalUnitsPerPack}`,
      label: `${medicine.productName} — ${pack.level} (${pack.conversionLabel})`,
    }))
  );
}
