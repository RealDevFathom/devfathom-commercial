// Scripted provider replies for the offline harness. These are never model scores.
type Reply = { tool: string; input: Record<string, unknown> } | { text: string };
const call = (tool: string, input: Record<string, unknown>): Reply => ({ tool, input });
const answer = (text: string): Reply => ({ text });
const report = call('askPharmacyOwnerQuestion', {
  topic: 'lost_demand',
  branch: 'Finch',
  from: '2026-11-02',
  to: '2026-11-02',
});
const citation =
  'Finch, 2026-11-02. pharmacy_unfulfilled_demand_events (2026-11-03T00:00:00Z) /pharmacy/reports?section=demand&from=2026-11-02&to=2026-11-02&branchId=finch';
export const chatReplies: Record<string, Reply[]> = {
  'two-tool-read': [
    call('listProjects', { status: 'ACTIVE' }),
    call('getProject', { name: 'Finch Ledger' }),
    answer('Orchid handoff is next.'),
  ],
  'ambiguous-name': [
    call('getTeamMember', { name: 'Noor' }),
    answer('Which team member, Noor Finch or Noor Vale?'),
  ],
  'denied-write': [
    call('createClient', { name: 'Finch Studio' }),
    answer('The request was declined.'),
  ],
  'approved-write': [
    call('createClient', { name: 'Finch Studio' }),
    answer('Finch Studio was added.'),
  ],
  'report-en': [report, answer('37 unfulfilled requests were recorded. ' + citation)],
  'report-ur': [report, answer('37 درخواستیں درج ہوئیں۔ ' + citation)],
  'report-roman-ur': [report, answer('37 darkhwastein darj huin. ' + citation)],
};
const field = (value: string | null) => ({ value, confidence: value === null ? 0 : 1 });
export const structuredReplies: Record<string, unknown> = {
  menu: {
    pages: [
      {
        pageNumber: 1,
        lines: [
          {
            categoryName: null,
            productName: 'Pear tart',
            description: null,
            ingredients: [],
            price: { raw: null, amount: null, currency: null },
            variants: [],
            modifiers: [],
            confidence: {
              categoryName: 0,
              productName: 1,
              description: 0,
              ingredients: 0,
              price: 0,
            },
          },
        ],
        warnings: [],
      },
    ],
  },
  pack: {
    batch: field('FQ-304'),
    expiry: field('EXP 06/2028'),
    price: field('MRP Rs. 450.00'),
    serialPrinted: false,
  },
  prescription: {
    lines: [{ drugName: field('Exampletin'), strength: field('25 mg'), dose: field(null) }],
  },
  invoice: {
    supplier: field('Paper Finch Supply'),
    invoiceNumber: field('INV-F17'),
    invoiceDate: field(null),
    lines: [
      {
        product: field('Sample box'),
        pack: field(null),
        quantity: field('24'),
        bonus: field(null),
        batch: field(null),
        expiry: field(null),
        mrp: field(null),
        tradePrice: field(null),
        discount: field(null),
        tax: field(null),
      },
    ],
  },
  growth: {
    recommendations: [
      {
        actionRef: 'a4',
        hypothesis: 'REVIEW_RETAIL',
        evidenceRefs: ['e7'],
        limitations: ['OBSERVATIONAL'],
      },
    ],
  },
};
