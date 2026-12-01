import { createHash } from 'node:crypto';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { Prepared } from '../../../../tools/abuzar-import/prepared';
import { AbuzarReviewError, runAbuzarStep } from './abuzar-run';

export function stockChunks<T>(rows: T[]): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < rows.length; i += 500) result.push(rows.slice(i, i + 500));
  return result;
}
type Scope = Parameters<typeof runAbuzarStep>[1];
type Options = Parameters<typeof runAbuzarStep>[3];
type Run = <T>(fn: (db: ScopedDb) => Promise<T>) => Promise<T>;
export async function postStockChunks(
  transaction: Run,
  scope: Scope,
  data: Prepared,
  options: Options,
  confirmation: string,
  secret?: string
) {
  const key = createHash('sha256')
    .update(JSON.stringify([scope, data.checksum, options, confirmation]))
    .digest('hex');
  const { report, approved } = await transaction(async (db) => {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'pharmacy-abuzar:' + scope.organizationId},0))`;
    const report = await runAbuzarStep(db, scope, data, options);
    if (report.blocked)
      throw new AbuzarReviewError('Posted sales require the owner to choose add to existing.');
    const prior = await db.auditLog.findFirst({
      where: {
        organizationId: scope.organizationId,
        actorId: scope.actorId,
        action: 'pharmacy.abuzar.stockReview',
        targetId: key,
      },
      select: { metadata: true },
    });
    if (prior) {
      const metadata = prior.metadata as { approved: Record<string, string> };
      return { report, approved: metadata.approved };
    }
    if (report.confirmation !== confirmation)
      throw new AbuzarReviewError('Review the current dry run totals before applying this step.');
    const approved = Object.fromEntries(report.stockTargets.map((t) => [t.id, t.hash]));
    if (report.create)
      await db.auditLog.create({
        data: {
          organizationId: scope.organizationId,
          actorId: scope.actorId,
          source: 'REST_API',
          category: 'PHARMACY',
          operation: 'CREATE',
          action: 'pharmacy.abuzar.stockReview',
          targetId: key,
          metadata: { approved },
        },
      });
    return { report, approved };
  });
  const initial = new Map(report.stockTargets.map((t) => [t.id, t.hash]));
  const approvedRows = data.tables.stock.filter((r) => Object.hasOwn(approved, r.RowID));
  let applied = 0;
  for (const rows of stockChunks(approvedRows)) {
    const subset = { ...data, tables: { ...data.tables, stock: rows } };
    applied += await transaction(async (db) => {
      const current = await runAbuzarStep(db, scope, subset, options);
      if (
        current.blocked ||
        current.stockTargets.some((t) => approved[t.id] !== t.hash) ||
        current.skipped.some((s) => s.reason !== 'already imported')
      )
        throw new AbuzarReviewError('Stock changed. Review the remaining opening rows.');
      if (!current.create) return 0;
      if (current.stockTargets.some((t) => !initial.has(t.id)))
        throw new AbuzarReviewError('Review the current dry run.');
      return (await runAbuzarStep(db, scope, subset, options, current.confirmation, secret))
        .applied;
    });
  }
  return { ...report, applied };
}
