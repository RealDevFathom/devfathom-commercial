import { describe, expect, it, vi } from 'vitest';
import type { TextStreamPart, ToolSet, UIMessage } from 'ai';

import {
  checkGrounding,
  checkableFigures,
  createAnswerGuardTransform,
  DOSING_REJECTED_TEXT,
  extractFigures,
  GROUNDING_REJECTED_TEXT,
  GroundingEvidence,
  LANGUAGE_REJECTED_TEXT,
} from './grounding';

function evidenceFrom(...outputs: unknown[]) {
  const evidence = new GroundingEvidence();
  for (const output of outputs) evidence.addToolOutput(output);
  return evidence;
}

const grounded = (text: string, evidence: GroundingEvidence) => checkGrounding(text, evidence).ok;

// Realistic tool results, shaped as the number-grounding investigation found them.
const pharmacyClaims = {
  kind: 'answer',
  branches: [{ id: 'br_gulberg_01', name: 'Gulberg' }],
  period: { from: '2026-11-01', to: '2026-11-01' },
  claims: [
    {
      metricKey: 'salesMinor',
      label: 'Sales',
      value: 12_345_600,
      definition: 'Completed sale lines, net of refunds.',
      scope: {
        contract: 'branch',
        branchIds: ['br_gulberg_01'],
        from: '2026-11-01',
        to: '2026-11-01',
      },
      freshness: { asOf: '2026-11-01T18:30:00.000Z' },
      drillThrough:
        '/pharmacy/reports/operations?section=sales&branch=br_gulberg_01&from=2026-11-01&to=2026-11-01',
    },
    { metricKey: 'cashVarianceMinor', label: 'Cash variance', value: -45_050 },
    { metricKey: 'openStockSignals', label: 'Open stock signals', value: 17 },
    { metricKey: 'khataAgingMinor', label: 'Khata aging', value: 98_765_00 },
  ],
  instruction:
    'Use only these claims. Every numeric statement must retain its metric definition, scope, freshness, and drill-through link.',
};

const pharmacyLeakage = {
  kind: 'answer',
  currency: null,
  moneyUnit: 'integer_minor',
  facts: [
    { discountMinor: 150_000, writeOffMinor: 25_050, shrinkageMinor: 4_950, totalMinor: 180_000 },
  ],
};

const repeatPurchasing = {
  kind: 'answer',
  horizons: [
    {
      days: 30,
      status: 'known',
      denominator: 412,
      repeated: 137,
      immatureExcluded: 12,
      ratePercent: (137 / 412) * 100,
    },
    {
      days: 60,
      status: 'known',
      denominator: 300,
      repeated: 129,
      immatureExcluded: 40,
      ratePercent: 43,
    },
  ],
};

const restaurantSales = {
  kind: 'answer',
  moneyUnit: 'Decimal major-unit strings in the source ledger currency.',
  currency: { status: 'unknown', code: null },
  metrics: {
    grossSales: { value: '284500.5' },
    netSales: { value: '261230' },
    refunds: { value: '-1200.75' },
    averageCheck: { value: null },
  },
  coverage: { expectedDayCount: 7, closedDayCount: 6, missingClosedDayCount: 1 },
};

const financeSummary = {
  incomeByCurrency: [
    { currency: 'PKR', amount: 1_250_000 },
    { currency: 'USD', amount: 4_820.5 },
  ],
  expenseByCurrency: [{ currency: 'PKR', amount: 312_400 }],
  profitByCurrency: [{ currency: 'PKR', amount: 937_600 }],
  incomeCount: 23,
  invoices: { count: 14 },
  period: { start: new Date('2026-10-01'), end: new Date('2026-10-31') },
};

const taskSearch = {
  count: 3,
  tasks: [
    { id: 'cm3x9k2', title: 'Fix login', dueDate: new Date('2026-11-04'), overdue: false },
    { id: 'cm3x9k3', title: 'Ship invoices', dueDate: new Date('2026-11-01'), overdue: true },
    { id: 'cm3x9k4', title: 'Audit', dueDate: null, overdue: false },
  ],
  checklist: { progress: '3/5' },
};

describe('extractFigures', () => {
  it('reads currency prefixes, separators, decimals, signs and percent', () => {
    const figures = extractFigures('Rs 1,23,456 and PKR 2,500.50, $4,820.5, -45.5 and 12.5%');
    expect(figures.map((figure) => figure.value)).toEqual([123456, 2500.5, 4820.5, 45.5, 12.5]);
    expect(figures.at(-1)?.percent).toBe(true);
    expect(figures[1]!.tolerance).toBeCloseTo(0.005);
  });

  it('applies k, lakh, crore and million scales with their displayed precision', () => {
    const [k, lakh, crore, million, mn] = extractFigures(
      '12k, 1.2 lakh, 3 crore, 1.25 million, 4.2M'
    );
    expect(k).toMatchObject({ value: 12_000, tolerance: 500 });
    expect(lakh).toMatchObject({ value: 120_000, tolerance: 5_000 });
    expect(crore).toMatchObject({ value: 30_000_000 });
    expect(million).toMatchObject({ value: 1_250_000 });
    expect(mn).toMatchObject({ value: 4_200_000 });
  });

  it('skips identifiers, links, dates, times, ordinals and list markers', () => {
    const text = [
      '12. Invoice INV-0042 for Q3 (see [report](/pharmacy/reports?days=30&from=2026-11-01))',
      'Due 2026-11-04T10:00:00Z, at 10:30 am, on 2nd November 2026 or Nov 3, 2026, 02/11/2026, by 5pm',
      'https://example.test/x/999 and the 21st item #42 v2',
    ].join('\n');
    expect(extractFigures(text)).toEqual([]);
  });

  it('treats Urdu digits as ASCII digits', () => {
    expect(extractFigures('فروخت ۱۲۵۰ روپے').map((figure) => figure.value)).toEqual([1250]);
  });

  it('exempts small plain integers and years but not small money or percentages', () => {
    expect(checkableFigures('3 tasks in 2026, 10 people')).toEqual([]);
    expect(checkableFigures('Rs 5 and 5% and 11 tasks').map((figure) => figure.raw)).toEqual([
      'Rs 5',
      '5%',
      '11',
    ]);
  });
});

describe('Urdu and Roman Urdu scales', () => {
  it('reads hazar, lakh, crore, karor and arab in Roman Urdu and Urdu script', () => {
    const values = extractFigures(
      '50 hazar, 2 hazaar, 1.2 لاکھ, 3 crore, 4 karor, 2 کروڑ, 7 ہزار, 1 arab, ۱٫۵ ارب'
    ).map((figure) => figure.value);
    expect(values).toEqual([
      50_000, 2_000, 120_000, 30_000_000, 40_000_000, 20_000_000, 7_000, 1e9, 1.5e9,
    ]);
  });

  it('grounds salesMinor stated in Roman Urdu or Urdu scale words', () => {
    const evidence = evidenceFrom({ claims: [{ metricKey: 'salesMinor', value: 5_000_000 }] });
    expect(grounded('Aaj ki sales 50 hazar rupay hain.', evidence)).toBe(true);
    expect(grounded('آج کی سیل 50 ہزار روپے ہے', evidence)).toBe(true);
    expect(grounded('آج کی سیل ۵۰ ہزار روپے ہے', evidence)).toBe(true);
    expect(grounded('Aaj ki sales 60 hazar rupay hain.', evidence)).toBe(false);
    const lakh = evidenceFrom({ claims: [{ metricKey: 'salesMinor', value: 12_000_000 }] });
    expect(grounded('آج کی سیل 1.2 لاکھ روپے', lakh)).toBe(true);
    expect(grounded('Aaj ki sales 1.2 lakh hain.', lakh)).toBe(true);
    expect(grounded('آج کی سیل 1.5 لاکھ روپے', lakh)).toBe(false);
  });
});

describe('date and year exemptions', () => {
  const raws = (text: string) => checkableFigures(text).map((figure) => figure.raw);

  it('exempts a year only where it reads as one', () => {
    expect(raws('Sales in 2026 beat 2025-26 and FY2026.')).toEqual([]);
    expect(raws('Since 2024 we have grown; FY 2025 closed in November 2025.')).toEqual([]);
    expect(raws('Compare 2024–2026 and Q3 2026, as of 2026.')).toEqual([]);
    expect(raws('Due 15 May 2026 and 2026-11-02.')).toEqual([]);
    expect(raws('We sold 2000 tablets.')).toEqual(['2000']);
    expect(raws('Shortfall of 1999 units.')).toEqual(['1999']);
    expect(raws('Stock fell from 2050 to 1980 boxes.')).toEqual(['2050', '1980']);
  });

  it('does not treat the verb may or the word mar as months', () => {
    expect(raws('About 45 may expire this week.')).toEqual(['45']);
    expect(raws('About 15 may expire this week.')).toEqual(['15']);
    expect(raws('Expiry on 15 May.')).toEqual([]);
    expect(raws('Expiry on 15 May 2026.')).toEqual([]);
    expect(raws('Expiry on the 15th may.')).toEqual([]);
    expect(raws('Expiry on 15 may 2026.')).toEqual([]);
    expect(raws('Expiry on May 15.')).toEqual([]);
    expect(raws('Sales may 15 rise; 12 mar 30 were lost.')).toEqual(['15', '12', '30']);
    expect(raws('Opened on 12 Mar and 3 March.')).toEqual([]);
    expect(raws('Expiry on 45 May.')).toEqual(['45']);
  });

  it('treats dd/mm and mm/dd short dates as dates', () => {
    const evidence = evidenceFrom({ value: 2000 });
    expect(raws('Sales on 15/11 were Rs 2,000.')).toEqual(['Rs 2,000']);
    expect(grounded('Sales on 15/11 were Rs 2,000.', evidence)).toBe(true);
    expect(grounded('Sales on 11/15 were Rs 2,000.', evidence)).toBe(true);
    expect(raws('Between 12/11 and 20/11 sales held.')).toEqual([]);
    expect(raws('Progress is 12/20 tasks; 45/50 later.')).toEqual(['12', '45']);
    expect(raws('Ratio 15.5/11 and 15/11.5.')).not.toEqual([]);
  });
});

describe('checkGrounding with realistic tool results', () => {
  it('accepts pharmacy minor-unit claims shown in major units, with and without suffixes', () => {
    const evidence = evidenceFrom(pharmacyClaims);
    expect(grounded("Today's sales at Gulberg were Rs 123,456.", evidence)).toBe(true);
    expect(grounded('Sales were Rs 1,23,456 (about 1.23 lakh).', evidence)).toBe(true);
    expect(grounded('Sales were 12,345,600 in minor units.', evidence)).toBe(true);
    expect(grounded('There are 17 open stock signals.', evidence)).toBe(true);
    expect(grounded('Khata aging is Rs 98,765.', evidence)).toBe(true);
  });

  it.each(['Revenue:98765', '**Sales**:98,765', 'Margin:17%', 'Total=98765', 'فروخت:۹۸۷۶۵'])(
    'checks compact figures in %s',
    (text) => {
      expect(grounded(text, evidenceFrom())).toBe(false);
      expect(grounded(text, evidenceFrom({ total: 98765, marginPercent: 17 }))).toBe(true);
    }
  );

  it.each([
    ['Revenue,98765', 98765],
    ['Revenue-98765', 98765],
    ['Net margin:.17%', 0.17],
    ['خالص منافع:۷٪', 7],
    ['منافع:۷ فیصد', 7],
  ] as const)('checks figures in %s without requiring whitespace', (text, value) => {
    expect(grounded(text, evidenceFrom())).toBe(false);
    expect(grounded(text, evidenceFrom({ value }))).toBe(true);
  });

  it('exempts record references and relative query strings, but checks adjacent amounts', () => {
    const refs = 'ID:1234 Ref=5299 INV-1234 inv-2026-0012 /pharmacy/reports?days=30&branch=97';
    expect(checkableFigures(refs)).toEqual([]);
    expect(grounded(refs + ' Amount:9999', evidenceFrom())).toBe(false);
  });

  it('requires the right scale for expiry claims, even with a numbered horizon', () => {
    const evidence = evidenceFrom({ metricKey: 'expiryValueMinor30', value: 27890 });
    for (const text of ['Rs 278.90', '27,890 paisa', '27,890 in minor units'])
      expect(grounded(text, evidence)).toBe(true);
    for (const text of ['Rs 27,890', 'PKR 27890', '27,890 روپے', 'Expiry:27890', '27,890%'])
      expect(grounded(text, evidence)).toBe(false);
  });

  it('keeps a horizon from authorizing a mislabelled paisa amount', () => {
    const evidence = evidenceFrom({
      claims: [
        {
          metricKey: 'expiryValueMinor30',
          label: 'Expiry value · 30 days',
          moneyUnit: 'integer_minor',
          value: 30,
          currency: 'PKR',
          display: 'Rs 0.30',
        },
      ],
    });
    evidence.addUserText('What expires in 30 days?');
    expect(grounded('Expiry within 30 days is Rs 0.30.', evidence)).toBe(true);
    expect(grounded('30 paisa', evidence)).toBe(true);
    for (const text of ['Rs 30', 'PKR 30', '₨ 30', '30 rupees', '۳۰ روپے'])
      expect(grounded(text, evidence)).toBe(false);
  });

  it('respects explicit minor units in user and tool text', () => {
    const evidence = evidenceFrom({ message: 'Book value is 11,500 in minor units.' });
    evidence.addUserText('How much is 27,890 paisa worth?');
    for (const text of ['Rs 278.90', '27,890 paisa', 'Rs 115', '11,500 paise'])
      expect(grounded(text, evidence)).toBe(true);
    for (const text of ['Rs 27,890', 'Rs 11,500']) expect(grounded(text, evidence)).toBe(false);
  });

  it('keeps counts and percentages unscaled under a report moneyUnit', () => {
    const evidence = evidenceFrom({
      moneyUnit: 'integer_minor',
      coverage: { observedRows: 42, rowsWithUnknownUnitCost: 26, coveragePercent: 33 },
      facts: [{ bookValueMinor: 27890 }, { amount: 11500 }],
    });
    expect(grounded('26 of 42 rows have unknown unit cost. Coverage:33%.', evidence)).toBe(true);
    expect(grounded('Rs 278.90 and Rs 115.', evidence)).toBe(true);
    for (const text of ['Rs 0.26', 'Rs 26', '26 paisa', 'Rs 0.42', 'Rs 33', 'Rs 0.33'])
      expect(grounded(text, evidence)).toBe(false);
  });

  it('accepts a negative variance stated as a shortfall', () => {
    const evidence = evidenceFrom(pharmacyClaims);
    expect(grounded('The cash variance is -Rs 450.50.', evidence)).toBe(true);
    expect(grounded('Cash was short by Rs 450.5.', evidence)).toBe(true);
  });

  it('rejects an invented or altered pharmacy figure', () => {
    const evidence = evidenceFrom(pharmacyClaims);
    expect(checkGrounding('Sales were Rs 125,000 and 17 signals.', evidence)).toEqual({
      ok: false,
      figures: 2,
      unmatched: 1,
    });
    expect(grounded('Sales were Rs 1.3 lakh.', evidence)).toBe(false);
    expect(grounded('Sales grew 14% on last week.', evidence)).toBe(false);
  });

  it('accepts integer-minor facts marked by moneyUnit', () => {
    const evidence = evidenceFrom(pharmacyLeakage);
    expect(
      grounded(
        'Leakage was Rs 1,800: discounts 1,500, write-offs 250.50, shrinkage 49.50.',
        evidence
      )
    ).toBe(true);
  });

  it('accepts ratePercent floats at displayed precision and as ratios', () => {
    const evidence = evidenceFrom(repeatPurchasing);
    expect(grounded('137 of 412 customers (33.3%) came back within 30 days.', evidence)).toBe(true);
    expect(grounded('The 30-day repeat rate is 33%.', evidence)).toBe(true);
    expect(grounded('That is a ratio of 0.33.', evidence)).toBe(true);
    expect(grounded('60-day repeat was 43% (129 of 300).', evidence)).toBe(true);
    expect(grounded('The 30-day repeat rate is 35%.', evidence)).toBe(false);
  });

  it('accepts restaurant decimal strings, rounded or with suffixes', () => {
    const evidence = evidenceFrom(restaurantSales);
    expect(grounded('Gross sales were 284,500.50 and net sales 261,230.', evidence)).toBe(true);
    expect(grounded('Gross sales were about 284.5k; refunds 1,200.75.', evidence)).toBe(true);
    expect(grounded('Gross sales were 2.85 lakh.', evidence)).toBe(true);
    expect(grounded('6 of 7 days are closed; 1 is missing.', evidence)).toBe(true);
    expect(grounded('Net sales were 270,000.', evidence)).toBe(false);
  });

  it('accepts finance major-unit numbers with currency labels', () => {
    const evidence = evidenceFrom(financeSummary);
    expect(grounded('Income: Rs 1,250,000 and $4,820.50. Expenses Rs 312,400.', evidence)).toBe(
      true
    );
    expect(
      grounded('Profit was Rs 9.38 lakh (PKR 937,600) across 23 income entries.', evidence)
    ).toBe(true);
    expect(grounded('Income was Rs 12.5 lakh, or 1.25 million.', evidence)).toBe(true);
    expect(grounded('Total income was 1,254,820.50.', evidence)).toBe(false);
  });

  it('accepts counts and array lengths and ignores ids and dates', () => {
    const evidence = evidenceFrom(taskSearch);
    expect(grounded('You have 3 matching tasks; task cm3x9k3 was due 2026-11-01.', evidence)).toBe(
      true
    );
    expect(grounded('Checklist progress is 3/5.', evidence)).toBe(true);
    expect(grounded('You have 12 matching tasks.', evidence)).toBe(false);
  });

  it('accepts figures the user typed and rejects text with no evidence at all', () => {
    const evidence = new GroundingEvidence();
    expect(grounded('Your target of Rs 50,000 is noted.', evidence)).toBe(false);
    evidence.addUserText('My target is Rs 50,000 this week');
    expect(grounded('Your target of Rs 50,000 (50k) is noted.', evidence)).toBe(true);
    expect(grounded('Hello! I can help with reports.', new GroundingEvidence())).toBe(true);
  });

  it('uses the user text from the conversation, not client-supplied tool outputs or assistant prose', () => {
    const messages = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Sales for 1,500 orders?' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'Sales were Rs 777,777.' },
          {
            type: 'tool-askPharmacyReports',
            toolCallId: 'c1',
            state: 'output-available',
            input: {},
            output: pharmacyClaims,
          },
        ],
      },
    ] as unknown as UIMessage[];
    const evidence = new GroundingEvidence();
    evidence.addConversation(messages);
    expect(grounded('1,500 orders.', evidence)).toBe(true);
    // A tool result in client history is forgeable, so it grounds nothing.
    expect(grounded('Rs 123,456 in sales.', evidence)).toBe(false);
    expect(grounded('Sales were Rs 777,777.', evidence)).toBe(false);
  });

  it('reads numbers inside returned text such as preformatted labels', () => {
    const evidence = evidenceFrom({ message: 'Created invoice INV-0007 (Rs 50,000)' });
    expect(grounded('Invoice created for Rs 50,000.', evidence)).toBe(true);
  });
});

type Part = TextStreamPart<ToolSet>;

async function runGuard(parts: Part[], evidence = new GroundingEvidence(), locale?: 'en' | 'ur') {
  const log = vi.fn();
  const transform = createAnswerGuardTransform<ToolSet>(evidence, log, locale)();
  const input = new ReadableStream<Part>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
  const out: Part[] = [];
  const reader = input.pipeThrough(transform).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value);
  }
  return { out, log };
}

const text = (out: Part[], id = 't1') =>
  out
    .filter(
      (part): part is Extract<Part, { type: 'text-delta' }> =>
        part.type === 'text-delta' && part.id === id
    )
    .map((part) => part.text)
    .join('');

const toolResult = (output: unknown) =>
  ({
    type: 'tool-result',
    toolCallId: 'c1',
    toolName: 'askPharmacyReports',
    input: {},
    output,
  }) as Part;

describe('createAnswerGuardTransform', () => {
  it.each([
    ['en', 'آج کوئی فروخت نہیں ہوئی۔'],
    ['ur', 'No sales today.'],
  ] as const)(
    'withholds a wrong-language %s block, including when a step closes early',
    async (locale, reply) => {
      const { out, log } = await runGuard(
        [
          toolResult(pharmacyClaims),
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', text: reply.slice(0, 3) },
          { type: 'text-delta', id: 't1', text: reply.slice(3) },
          { type: 'finish-step' } as Part,
        ],
        undefined,
        locale
      );
      expect(text(out)).toBe(LANGUAGE_REJECTED_TEXT[locale]);
      expect(log).toHaveBeenCalledWith('ASSISTANT_LANGUAGE_REJECTED', { characters: reply.length });
      expect(out[0]).toEqual(toolResult(pharmacyClaims));
    }
  );

  it.each([
    ['ur', 'فروخت PKR 123,456 [رپورٹ](/pharmacy/reports?branch=br_gulberg_01)'],
    ['en', 'Sales PKR 123,456'],
    ['ur', 'PKR 123,456'],
  ] as const)('keeps grounded %s figures and links unchanged', async (locale, reply) => {
    const { out, log } = await runGuard(
      [
        toolResult(pharmacyClaims),
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', text: reply },
        { type: 'text-end', id: 't1' },
      ],
      undefined,
      locale
    );
    expect(text(out)).toBe(reply);
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    ['Take 2 tablets daily.', 'ASSISTANT_DOSING_REJECTED', 'فارماسسٹ'],
    ['Revenue was 9876543.', 'ASSISTANT_GROUNDING_REJECTED', 'تصدیق'],
  ])('keeps safety and evidence ahead of language for %s', async (reply, event, word) => {
    const { out, log } = await runGuard(
      [
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', text: reply },
        { type: 'text-end', id: 't1' },
      ],
      undefined,
      'ur'
    );
    expect(log).toHaveBeenCalledWith(event, expect.any(Object));
    expect(text(out)).toContain(word);
  });

  it('releases a grounded block once, keeping start → delta → end order', async () => {
    const { out, log } = await runGuard([
      { type: 'start-step', request: {}, warnings: [] } as unknown as Part,
      toolResult(pharmacyClaims),
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'Sales were ' },
      { type: 'text-delta', id: 't1', text: 'Rs 123,456.' },
      { type: 'text-end', id: 't1' },
      { type: 'finish-step' } as unknown as Part,
    ]);
    expect(out.map((part) => part.type)).toEqual([
      'start-step',
      'tool-result',
      'text-start',
      'text-delta',
      'text-end',
      'finish-step',
    ]);
    expect(text(out)).toBe('Sales were Rs 123,456.');
    expect(log).not.toHaveBeenCalled();
  });

  it('replaces an ungrounded block and logs counts only', async () => {
    const { out, log } = await runGuard([
      toolResult(pharmacyClaims),
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'Sales were Rs 999,999 across 17 signals.' },
      { type: 'text-end', id: 't1' },
    ]);
    expect(text(out)).toBe(GROUNDING_REJECTED_TEXT);
    expect(log).toHaveBeenCalledExactlyOnceWith('ASSISTANT_GROUNDING_REJECTED', {
      figures: 2,
      unmatched: 1,
      evidence: expect.any(Number),
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('999');
  });

  it('checks a block against tool results that arrived before it only', async () => {
    const { out } = await runGuard([
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'Sales were Rs 123,456.' },
      { type: 'text-end', id: 't1' },
      toolResult(pharmacyClaims),
    ]);
    expect(text(out)).toBe(GROUNDING_REJECTED_TEXT);
  });

  it('replaces dosing instructions with the refer-to-pharmacist message', async () => {
    const { out, log } = await runGuard([
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'Take 2 tablets twice a day after meals.' },
      { type: 'text-end', id: 't1' },
    ]);
    expect(text(out)).toBe(DOSING_REJECTED_TEXT);
    expect(log).toHaveBeenCalledWith('ASSISTANT_DOSING_REJECTED', expect.any(Object));
  });

  it('guards interleaved ids independently', async () => {
    const { out } = await runGuard([
      toolResult(pharmacyClaims),
      { type: 'text-start', id: 'a' },
      { type: 'text-start', id: 'b' },
      { type: 'text-delta', id: 'a', text: 'Sales Rs 123,456.' },
      { type: 'text-delta', id: 'b', text: 'Sales Rs 5,000,000.' },
      { type: 'text-end', id: 'b' },
      { type: 'text-end', id: 'a' },
    ]);
    expect(text(out, 'a')).toBe('Sales Rs 123,456.');
    expect(text(out, 'b')).toBe(GROUNDING_REJECTED_TEXT);
    const order = out.map((part) => `${part.type}:${(part as { id?: string }).id}`);
    expect(order.indexOf('text-start:b')).toBeLessThan(order.indexOf('text-delta:b'));
    expect(order.indexOf('text-delta:b')).toBeLessThan(order.indexOf('text-end:b'));
  });

  it('closes a block left open at finish-step and drops anything sent for it later', async () => {
    const { out } = await runGuard([
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'Sales were Rs 999,999.' },
      { type: 'finish-step' } as unknown as Part,
      { type: 'text-delta', id: 't1', text: ' Unchecked Rs 1.' },
      { type: 'text-end', id: 't1' },
    ]);
    expect(out.map((part) => part.type)).toEqual([
      'text-start',
      'text-delta',
      'text-end',
      'finish-step',
    ]);
    expect(text(out)).toBe(GROUNDING_REJECTED_TEXT);
  });

  it('releases a block still open when the stream ends', async () => {
    const { out } = await runGuard([
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'All clear.' },
    ]);
    expect(out.map((part) => part.type)).toEqual(['text-start', 'text-delta', 'text-end']);
    expect(text(out)).toBe('All clear.');
  });

  it('drops text for an id that never started', async () => {
    const { out } = await runGuard([{ type: 'text-delta', id: 'x', text: 'Rs 1,000,000' }]);
    expect(out).toEqual([]);
  });

  it('ignores preliminary tool results as evidence', async () => {
    const { out } = await runGuard([
      { ...toolResult({ value: 4321 }), preliminary: true } as Part,
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'Value 4,321.' },
      { type: 'text-end', id: 't1' },
    ]);
    expect(text(out)).toBe(GROUNDING_REJECTED_TEXT);
  });
});
