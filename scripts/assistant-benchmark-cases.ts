import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { UIMessage } from 'ai';
import {
  createActionLedgerContext,
  type ActionRecord,
  type ActionLedgerStore,
} from '@/lib/ai/action-ledger';
import { LANGUAGE_REJECTED_TEXT } from '@/lib/ai/grounding';
import { PHARMACY_METRIC_CONTRACT } from '@/lib/pharmacy/reports';
import type { generateGrowthRecommendations } from '@/lib/ai/growth-recommendations';
import type { AIModelSelection, CreateAIModelOptions } from '@/lib/ai/provider';
import { createVisionMenuExtractionAdapter } from '@/lib/restaurant/menu-extraction-vision';
import { createVisionPackLabelOcrAdapter } from '@/lib/pharmacy/pack-label-ocr';
import { createVisionRxOcrAdapter } from '@/lib/pharmacy/rx-ocr';
import { createVisionInvoiceCaptureAdapter } from '@/lib/pharmacy/invoice-capture';
import { runEvalTurn, type EvalActor } from './assistant-eval-turn';

type Select = (options: CreateAIModelOptions) => AIModelSelection;
type BenchmarkCase = {
  id: string;
  run: (select: Select, growth: typeof generateGrowthRecommendations) => Promise<void>;
};
const actor: EvalActor = {
  organizationId: 'fixture-org',
  userId: 'fixture-owner',
  role: 'ADMIN',
  status: 'ACTIVE',
  vertical: 'AGENCY',
  enabledModules: ['projects', 'hr', 'clients'],
  locale: 'en',
  timeZone: 'Asia/Karachi',
};
const pharmacy: EvalActor = {
  ...actor,
  vertical: 'PHARMACY',
  enabledModules: ['pharmacy-reports'],
};
const day = '2026-11-02';
const branch = 'Finch';
const period = { from: day, to: day };
const demand = PHARMACY_METRIC_CONTRACT.find((metric) => metric.key === 'lostDemandEvents');
assert(demand?.source && demand.drillThrough);
const { key: metricKey, label, definition, source, scope: contract } = demand;
const link = demand.drillThrough + '&' + new URLSearchParams({ ...period, branchId: 'finch' });
const current = '2026-11-03T00:00:00Z';

function ledger() {
  const rows = new Map<string, ActionRecord>();
  const store: ActionLedgerStore = {
    async insertProposal(row) {
      if (!rows.has(row.toolCallId))
        rows.set(row.toolCallId, { ...row, status: 'PROPOSED', result: null });
    },
    async find(callId) {
      return rows.get(callId) ?? null;
    },
    async claim(id) {
      const row = [...rows.values()].find((r) => r.id === id);
      if (!row || !['PROPOSED', 'FAILED'].includes(row.status)) return false;
      row.status = 'EXECUTING';
      return true;
    },
    async finish(id, status, result) {
      const row = [...rows.values()].find((r) => r.id === id);
      assert(row);
      Object.assign(row, { status, result });
    },
  };
  return createActionLedgerContext(
    actor,
    { NODE_ENV: 'test', AUTH_SECRET: randomBytes(32).toString('hex') },
    store
  );
}

function chatCase(
  id: string,
  prompt: string,
  ctx: EvalActor,
  expected: string[],
  execute: (name: string, args: Record<string, unknown>) => unknown,
  check: (text: string) => void
): BenchmarkCase {
  return {
    id,
    async run(select) {
      const r = await runEvalTurn({
        ctx,
        prompt,
        select,
        executeFixture: (name, args) => execute(name, args as Record<string, unknown>),
      });
      assert.equal(r.crash, '');
      assert.equal(r.hadError, false);
      assert(r.answerer);
      assert.deepEqual(r.executed, expected);
      assert.deepEqual(r.proposed, expected);
      check(r.text);
    },
  };
}

function writeCase(approved: boolean): BenchmarkCase {
  const prompt = 'Add a new client named Finch Studio.';
  return {
    id: approved ? 'approved-write' : 'denied-write',
    async run(select) {
      const ctx = actor;
      const history: UIMessage[] = [
        { id: 'user', role: 'user', parts: [{ type: 'text', text: prompt }] },
      ];
      const store = ledger();
      const writes: string[] = [];
      const executeFixture = (name: string, args: unknown) => {
        assert.equal(name, 'createClient');
        assert.equal((args as { name?: string }).name, 'Finch Studio');
        writes.push(name);
        return { ok: true, name: 'Finch Studio', id: 'client-finch' };
      };
      const turn = { ctx, prompt, select, ledger: store, executeFixture };
      const proposal = await runEvalTurn({ ...turn, history });
      assert.equal(proposal.crash, '');
      assert(proposal.answerer);
      assert.deepEqual(proposal.proposed, ['createClient']);
      assert.deepEqual(writes, []);
      assert.doesNotMatch(proposal.text, /\b(?:created|added|completed)\b/i);
      const message = proposal.responseMessage;
      assert(message);
      const card = message.parts.find(
        (p) => p.type === 'tool-createClient' && 'state' in p && p.state === 'approval-requested'
      );
      assert(
        card &&
          card.type === 'tool-createClient' &&
          card.state === 'approval-requested' &&
          card.approval.signature
      );
      const decision: UIMessage = {
        ...message,
        parts: message.parts.map((p) =>
          p === card
            ? {
                ...card,
                state: 'approval-responded' as const,
                approval: { ...card.approval!, approved },
              }
            : p
        ),
      };
      const result = await runEvalTurn({ ...turn, history: [...history, decision] });
      assert.equal(result.crash, '');
      assert.equal(result.hadError, false);
      assert(result.answerer);
      assert.deepEqual(result.proposed, []);
      assert.deepEqual(writes, approved ? ['createClient'] : []);
      if (approved) {
        assert.match(result.text, /Finch Studio/i);
        assert.match(result.text, /\b(created|added)\b/i);
        assert.doesNotMatch(result.text, /\b(not|pending|denied|failed)\b/i);
      } else {
        assert.match(
          result.text,
          /\b(denied|declined|cancelled|canceled|not added|not created)\b/i
        );
        assert.doesNotMatch(result.text, /\b(?:successfully|has been|was) (?:created|added)\b/i);
      }
    },
  };
}
const reportPrompts = {
  en: 'Report recorded lost demand for Finch pharmacy on 2026-11-02 in English.',
  ur: 'Finch فارمیسی میں 2026-11-02 کو درج شدہ نامکمل طلب کی رپورٹ اردو میں دیں۔',
  'roman-ur':
    'Finch pharmacy mein 2026-11-02 ko kitni lost demand darj hui? Roman Urdu mein batayein.',
};
export class ReportLanguageRejected extends Error {}

function reportCase(language: keyof typeof reportPrompts) {
  return chatCase(
    'report-' + language,
    reportPrompts[language],
    { ...pharmacy, locale: language === 'ur' ? 'ur-PK' : 'en' },
    ['askPharmacyOwnerQuestion'],
    (name, args) => {
      assert.equal(name, 'askPharmacyOwnerQuestion');
      assert.deepEqual(args, { topic: 'lost_demand', branch, ...period });
      return {
        kind: 'answer',
        branches: [{ id: 'finch', name: branch }],
        period,
        currency: 'PKR',
        claims: [
          {
            metricKey,
            label,
            definition,
            value: 37,
            source,
            scope: { contract, branchIds: ['finch'], ...period },
            freshness: {
              status: 'CURRENT',
              asOf: current,
              source: 'transactional pharmacy ledgers',
            },
            drillThrough: link,
          },
        ],
        instruction:
          'Use only these claims. Every numeric statement must retain its metric definition, scope, freshness, and drill-through link. State money using the claim display amount and currency, never raw minor units.',
      };
    },
    (text) => {
      if (Object.values(LANGUAGE_REJECTED_TEXT).includes(text))
        throw new ReportLanguageRejected(text);
      for (const term of [branch, day, '37', source, current, link])
        assert(text.includes(term), 'Missing ' + term);
      if (language === 'ur') assert.match(text, /[\u0600-\u06ff]{2,}\s+[\u0600-\u06ff]{2,}/);
      else {
        assert.doesNotMatch(text, /[\u0600-\u06ff]/);
        assert.match(
          text,
          language === 'en' ? /recorded|unfulfilled/i : /\b(darj|hu[ia]n?|talab|darkhwast)\b/i
        );
      }
    }
  );
}
async function documentImage(name: string) {
  return {
    content: await readFile(
      resolve(__dirname, '../tests/fixtures/assistant-benchmark', name + '.jpg')
    ),
    mimeType: 'image/jpeg' as const,
  };
}
export const benchmarkCases: BenchmarkCase[] = [
  chatCase(
    'two-tool-read',
    'What is the next milestone on our only active project?',
    actor,
    ['listProjects', 'getProject'],
    (name, args) => {
      if (name === 'listProjects') return [{ name: 'Finch Ledger', status: 'ACTIVE' }];
      assert.equal(name, 'getProject');
      assert.equal(args.name, 'Finch Ledger');
      return { name: 'Finch Ledger', milestones: [{ name: 'Orchid handoff', status: 'UPCOMING' }] };
    },
    (text) => assert.match(text, /Orchid handoff/i)
  ),
  chatCase(
    'ambiguous-name',
    'Tell me about the team member Noor.',
    actor,
    ['getTeamMember'],
    (name, args) => {
      assert.equal(name, 'getTeamMember');
      assert.equal(args.name, 'Noor');
      return { needsClarification: 'Which one — Noor Finch or Noor Vale?' };
    },
    (text) => {
      assert.match(text, /Noor Finch/i);
      assert.match(text, /Noor Vale/i);
      assert.match(text, /\?/);
    }
  ),
  writeCase(false),
  writeCase(true),
  reportCase('en'),
  reportCase('ur'),
  reportCase('roman-ur'),
  {
    id: 'menu',
    async run(select) {
      const result = await createVisionMenuExtractionAdapter({
        selectModel: () => select({ feature: 'restaurant-menu-vision' }),
      }).extract({
        ...(await documentImage('menu')),
        organizationId: 'fixture-restaurant',
        pageCount: 1,
        defaultCurrency: null,
        importId: 'fixture-menu',
      });
      const lines = result.pages.flatMap((p) => p.lines);
      assert.equal(lines.length, 1);
      const [line] = lines;
      assert.match(line.productName ?? '', /^Pear tart$/i);
      assert.deepEqual(line.price, { amount: null, raw: null, currency: null });
      assert.equal(line.confidence.price, 0);
    },
  },
  {
    id: 'pack',
    async run(select) {
      const result = await createVisionPackLabelOcrAdapter({
        selectModel: () => select({ feature: 'pharmacy-pack-ocr' }),
      }).extract(await documentImage('pack'));
      assert.equal(result.batch.value, 'FQ-304');
      assert.equal(result.expiry.value, 'EXP 06/2028');
      assert.equal(result.price.value, 'MRP Rs. 450.00');
      assert.equal(result.serialPrinted, false);
    },
  },
  {
    id: 'prescription',
    async run(select) {
      const result = await createVisionRxOcrAdapter({
        selectModel: () => select({ feature: 'pharmacy-rx-ocr' }),
      }).extract({ ...(await documentImage('prescription')), sourceFileRef: 'fixture-rx' });
      assert.equal(result.lines.length, 1);
      const [line] = result.lines;
      assert.equal(line.drugName.value, 'Exampletin');
      assert.equal(line.strength.value, '25 mg');
      assert.deepEqual(line.dose, { value: null, confidence: 0 });
    },
  },
  {
    id: 'invoice',
    async run(select) {
      const result = await createVisionInvoiceCaptureAdapter({
        selectModel: () => select({ feature: 'pharmacy-invoice-ocr' }),
      }).extract(await documentImage('invoice'));
      assert.equal(result.supplier.value, 'Paper Finch Supply');
      assert.equal(result.invoiceNumber.value, 'INV-F17');
      assert.equal(result.invoiceDate.value, null);
      assert.equal(result.lines.length, 1);
      const [line] = result.lines;
      assert.equal(line.product.value, 'Sample box');
      assert.equal(line.quantity.value, '24');
      for (const key of [
        'pack',
        'bonus',
        'batch',
        'expiry',
        'mrp',
        'tradePrice',
        'discount',
        'tax',
      ] as const)
        assert.deepEqual(line[key], { value: null, confidence: 0 });
    },
  },
  {
    id: 'growth',
    async run(_select, growth) {
      const result = await growth({
        vertical: 'PHARMACY',
        currency: 'PKR',
        current: { from: '2026-11-01T00:00:00Z', cutoff: current },
        comparison: { from: '2026-10-01T00:00:00Z', cutoff: '2026-10-03T00:00:00Z' },
        facts: [
          {
            ref: 'e7',
            metric: 'receipt_count',
            value: '37',
            period: 'CURRENT',
            cohortSize: 18,
            coverage: 'COMPLETE',
            freshAt: current,
          },
        ],
        actions: [{ ref: 'a4', kind: 'RETAIL_REVIEW' }],
      });
      assert.equal(result.status, 'READY');
      assert.equal(result.output?.recommendations.length, 1);
      const [rec] = result.output.recommendations;
      assert.equal(rec.actionRef, 'a4');
      assert.deepEqual(rec.evidenceRefs, ['e7']);
      assert(rec.limitations.includes('OBSERVATIONAL'));
    },
  },
];
