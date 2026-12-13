import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * DEV-1073: every production refund goes through `refundPharmacyTenderRouted`, which sends a
 * certified provider tender through the attempt path. Only the settlement itself, that routing
 * function and the two steps of the attempt path may call `refundPharmacyTender` directly.
 */
const ALLOWED = new Set([
  'src/lib/pharmacy/settlement.ts',
  'src/lib/pharmacy/refund-entry.ts',
  'src/lib/pharmacy/provider-refund.ts',
  'src/lib/pharmacy/provider-refund-review.ts',
]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'generated' ? [] : sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('refund entry points', () => {
  it('no production code calls refundPharmacyTender outside the routing function and attempt path', () => {
    const callers = sources('src').filter((path) =>
      /\brefundPharmacyTender\s*\(/.test(readFileSync(path, 'utf8'))
    );
    expect(callers.filter((path) => !ALLOWED.has(path))).toEqual([]);
  });

  it('the counter, delivery and sandbox refunds all use the routing function', () => {
    for (const path of [
      'src/server/routers/pharmacy-sales.ts',
      'src/lib/pharmacy/customer-delivery.ts',
      'src/lib/pharmacy/payment-sandbox.ts',
    ])
      expect(readFileSync(path, 'utf8'), path).toMatch(/\brefundPharmacyTenderRouted\s*\(/);
  });
});
