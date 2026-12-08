import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import {
  planReorderDrafts,
  REORDER_MAX_DRAFT_LINES,
  type ReorderFact,
} from '@/lib/pharmacy/reorder-drafts';

const reorderDrafts = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: async () => ({
    session: { user: { id: 'buyer' } },
    organization: { id: 'org' },
  }),
}));
vi.mock('@/server/trpc', () => ({
  createTRPCContext: async () => ({
    session: { user: { id: 'buyer' } },
    entitlements: { organizationId: 'org' },
    db: {
      user: {
        findUnique: async () => ({
          role: 'EMPLOYEE',
          organizationRole: {
            permissions: [{ capability: 'pharmacy:procurement', effect: 'ALLOW' }],
          },
          permissionOverrides: [],
        }),
      },
    },
  }),
}));
vi.mock('@/lib/entitlements', () => ({ hasModule: () => true }));
vi.mock('@/server/routers/pharmacy-purchasing', () => ({
  pharmacyPurchasingRouter: {
    createCaller: () => ({
      workspace: async () => ({
        branches: [{ id: 'branch', name: 'Main', city: 'Sample', code: 'MAIN' }],
        reachableBranchIds: ['branch'],
        suppliers: [],
        medicines: [],
        approvers: [],
      }),
      reorderDrafts,
    }),
  },
}));
vi.mock('next/navigation', () => ({
  redirect: vi.fn(),
  useRouter: () => ({ refresh: vi.fn() }),
}));

import ReorderPage from './page';

afterEach(() => document.body.replaceChildren());

const notice =
  'Too many medicines need reordering to show at once. The first 5,000 are listed. Order these, then open this page again for the rest.';

it.each([true, false])(
  'renders 5,000 suggestions with cap notice present = %s',
  async (overflow) => {
    const facts = Array.from(
      { length: REORDER_MAX_DRAFT_LINES + Number(overflow) },
      (_, i): ReorderFact => ({
        medicineId: `med_${i}`,
        medicineName: `Medicine ${String(REORDER_MAX_DRAFT_LINES - i).padStart(4, '0')}`,
        reorderLevelUnits: REORDER_MAX_DRAFT_LINES + 1,
        soldUnits: 0,
        onHandUnits: i,
        inboundUnits: 0,
        supplierId: null,
        supplierName: null,
        supplierActive: false,
        packLevelId: null,
        canonicalUnitsPerPack: null,
        listPricePerPackMinor: null,
        discountBps: 0,
        taxBps: 0,
        taxCreditable: false,
        lineLeadTimeDays: null,
        observedLeadTimeDays: null,
      })
    );
    reorderDrafts.mockResolvedValue(planReorderDrafts(facts, { windowDays: 28, coverDays: 14 }));
    const markup = renderToStaticMarkup(await ReorderPage({ searchParams: Promise.resolve({}) }));
    document.body.innerHTML = markup;
    const view = document.body;
    const rows = [...view.querySelectorAll('li')].filter((row) =>
      row.textContent.startsWith('Medicine ')
    );

    expect(rows).toHaveLength(REORDER_MAX_DRAFT_LINES);
    expect(rows[0]).toBeVisible();
    expect(rows.at(-1)).toBeVisible();
    expect(rows[0]?.textContent).toContain(overflow ? 'Medicine 5000' : 'Medicine 0001');
    expect(rows.at(-1)?.textContent).toContain(overflow ? 'Medicine 0001' : 'Medicine 5000');
    expect(view.textContent).not.toContain('Medicine 0000');
    const notices = [...view.querySelectorAll('[role="status"]')].filter(
      (element) => element.textContent === notice
    );
    expect(notices).toHaveLength(Number(overflow));
    if (overflow) {
      expect(notices[0]).toBeVisible();
      expect(
        notices[0]!.compareDocumentPosition(rows[0]!) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    }
  }
);
