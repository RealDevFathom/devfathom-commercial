import { describe, expect, it } from 'vitest';

import { Prisma } from '@/generated/prisma/client';

import {
  hasPharmacyReportDimension,
  lotDimension,
  medicineHasIngredient,
} from './report-dimensions';

const lot = Prisma.sql`lot`;

describe('hasPharmacyReportDimension', () => {
  it.each([{}, { supplierId: '', ingredientId: '', batchId: '' }])(
    'does not narrow an unselected report (%j)',
    (filters) => expect(hasPharmacyReportDimension(filters)).toBe(false)
  );

  it.each(['supplierId', 'ingredientId', 'batchId'] as const)(
    'recognizes an independent %s filter',
    (field) => expect(hasPharmacyReportDimension({ [field]: 'synthetic-id' })).toBe(true)
  );
});

describe('medicineHasIngredient', () => {
  it('binds tenant, medicine and ingredient in the correlated predicate', () => {
    const predicate = medicineHasIngredient(
      Prisma.sql`${'synthetic-business'}`,
      Prisma.sql`${'synthetic-medicine'}`,
      'synthetic-ingredient'
    );
    expect(predicate.values).toEqual([
      'synthetic-business',
      'synthetic-medicine',
      'synthetic-ingredient',
    ]);
    expect(predicate.text).toContain('dim_ingredient."organizationId"=$1');
    expect(predicate.text).toContain('dim_ingredient."medicineId"=$2');
    expect(predicate.text).toContain('dim_ingredient."ingredientId"=$3');
  });
});

describe('lotDimension', () => {
  it('omits the SQL fragment for absent, empty or caller-suppressed filters', () => {
    for (const fragment of [
      lotDimension(lot, {}, true),
      lotDimension(lot, { supplierId: '', ingredientId: '', batchId: '' }, true),
      lotDimension(lot, { ingredientId: 'synthetic-ingredient' }, false),
    ]) {
      expect(fragment.text).toBe('');
      expect(fragment.values).toEqual([]);
    }
  });

  it('binds just the selected batch ID when used alone', () => {
    const fragment = lotDimension(lot, { batchId: 'synthetic-batch' }, true);
    expect(fragment.text).toBe('AND lot."manufacturingBatchId"=$1');
    expect(fragment.values).toEqual(['synthetic-batch']);
  });

  it('binds all dimensions in conjunction, reusing the supplier for both sources', () => {
    const filters = {
      batchId: 'synthetic-batch',
      ingredientId: 'synthetic-ingredient',
      supplierId: 'synthetic-supplier',
    };
    const fragment = lotDimension(lot, filters, true);
    expect(fragment.values).toEqual([
      'synthetic-batch',
      'synthetic-ingredient',
      'synthetic-supplier',
      'synthetic-supplier',
    ]);
    expect(fragment.text).toContain('AND lot."manufacturingBatchId"=$1 AND EXISTS');
    expect(fragment.text).toContain('dim_ingredient."ingredientId"=$2');
    expect(fragment.text).toContain('dim_receipt."supplierId"=$3');
    expect(fragment.text).toContain('dim_supplier."id"=$4');
    const callerMatchesIngredient = lotDimension(lot, filters, false);
    expect(callerMatchesIngredient.values).toEqual([
      'synthetic-batch',
      'synthetic-supplier',
      'synthetic-supplier',
    ]);
    expect(callerMatchesIngredient.text).not.toContain('dim_ingredient');
  });
});
