import { describe, expect, it } from 'vitest';
import { searchCounterCatalog } from '@/lib/pharmacy/counter';

type Call = { model: string; method: string; args: Record<string, unknown> };

const ORG = 'org-a';
const scope = { organizationId: ORG, branchId: 'branch-a' } as never;

function captureDb() {
  const calls: Call[] = [];
  const db = new Proxy(
    {},
    {
      get: (_t, model: string) =>
        new Proxy(
          {},
          {
            get:
              (_m, method: string) =>
              async (args: Record<string, unknown> = {}) => {
                calls.push({ model, method, args });
                // First-stage medicine reads (select id) yield a candidate so hydration runs.
                if (model === 'medicine' && method === 'findMany' && !args.include)
                  return [{ id: 'm1' }];
                return method === 'findFirst' ? null : [];
              },
          }
        ),
    }
  );
  return { db: db as never, calls };
}

// Every object reachable under a relation key must itself be organisation scoped.
function unscopedNested(value: unknown, path: string, out: string[]) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => unscopedNested(v, `${path}[${i}]`, out));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const relation = ['medicine', 'presentation', 'packLevel', 'batch', 'ingredient'].includes(key);
    const textFilter =
      child && typeof child === 'object' && ('startsWith' in child || 'contains' in child);
    if (relation && !textFilter && child && typeof child === 'object' && !Array.isArray(child)) {
      if (!('organizationId' in child)) out.push(`${path}.${key}`);
    }
    unscopedNested(child, `${path}.${key}`, out);
  }
}

describe('counter search nested reads are organisation scoped', () => {
  it('adds organizationId to every nested relation filter and include', async () => {
    const { db, calls } = captureDb();
    await searchCounterCatalog(db, scope, { query: 'para' });
    await searchCounterCatalog(db, scope, { query: '8964000000017' });
    expect(calls.length).toBeGreaterThan(5);
    const offenders: string[] = [];
    for (const c of calls) {
      unscopedNested(c.args.where, `${c.model}.${c.method}.where`, offenders);
      // include / select nested reads of presentations, strengths, packLevels
      const inc = (c.args.include ?? {}) as Record<string, unknown>;
      for (const key of ['presentations', 'strengths']) {
        if (key in inc) {
          const rel = inc[key] as { where?: { organizationId?: string } };
          if (rel.where?.organizationId !== ORG)
            offenders.push(`${c.model}.${c.method}.include.${key}`);
        }
      }
    }
    expect(offenders).toEqual([]);
    const hydrated = calls.find((c) => c.model === 'medicine' && c.args.include);
    expect(hydrated).toBeTruthy();
    const packs = calls.find((c) => c.model === 'packLevel');
    expect(
      (packs!.args.where as { presentation: { organizationId: string } }).presentation
        .organizationId
    ).toBe(ORG);
    const mrp = calls.find((c) => c.model === 'medicinePackMrp');
    expect(
      (
        mrp!.args.where as {
          packLevel: { organizationId: string; presentation: { organizationId: string } };
        }
      ).packLevel.presentation.organizationId
    ).toBe(ORG);
  });
});
