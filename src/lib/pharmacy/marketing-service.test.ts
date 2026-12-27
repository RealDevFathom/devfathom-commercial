import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  approveMarketingCampaign,
  approveMarketingTemplate,
  captureMarketingCampaign,
  createMarketingDraft,
  marketingConsent,
  marketingDraftInput,
  previewMarketingCampaign,
  requireCaptureWindow,
  WhatsAppComplianceError,
} from './marketing-service';

const scope = {
  organizationId: 'org-a',
  branchId: 'branch-a',
  actorId: 'owner-a',
  timezone: 'Asia/Karachi',
};
const now = new Date('2026-10-06T07:00:00Z');
const campaign = () => ({
  id: 'campaign-a',
  ...scope,
  status: 'APPROVED',
  ownerApprovedByUserId: 'owner-a',
  ownerApprovedAt: now,
  templateId: 'template-a',
  segmentId: 'segment-a',
  scheduledAt: now,
  promotesRegulatedItem: false,
  quietHours: { startHour: 22, endHour: 8 },
  frequencyCap: { max: 1, windowDays: 7 },
});
let row: ReturnType<typeof campaign>;
let captures: Array<Record<string, unknown>>;
let exclusions: Array<Record<string, unknown>>;
let optIn: boolean | null;
let revokedAt: Date | null;
let dateOfBirth: Date | null;
let catalog: string[];
let templateBody: string;
let policyRow: Record<string, unknown> | null;
let churnRows: Array<{ customerId: string; score: number }>;
let db: ScopedDb;
let mock: ReturnType<typeof database>;
function database() {
  return {
    $queryRaw: vi.fn(async () => [{ id: 'patient-a', patientId: 'patient-a' }]),
    pharmacyCampaign: {
      findFirst: vi.fn(async () => row),
      create: vi.fn(async ({ data }) => data),
      updateMany: vi.fn(async ({ where, data }) => {
        if (where.status !== row.status) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
      update: vi.fn(async ({ data }) => Object.assign(row, data)),
    },
    pharmacyMarketingTemplate: {
      findFirst: vi.fn(async () => ({
        id: 'template-a',
        body: templateBody,
        approvedByUserId: 'owner-a',
        approvedAt: now,
      })),
      create: vi.fn(async ({ data }) => ({ id: 'template-new', ...data })),
    },
    medicine: {
      findMany: vi.fn(async ({ where }) =>
        where.id ? [] : catalog.map((productName, i) => ({ id: `m${i}`, productName }))
      ),
    },
    medicineAlias: { findMany: vi.fn(async () => []) },
    ingredient: { findMany: vi.fn(async () => []) },
    pharmacyMarketingSegment: {
      findFirst: vi.fn(async () => ({
        definition: { version: 1, all: [{ field: 'receiptCount', operator: 'gte', value: 1 }] },
      })),
      create: vi.fn(async () => ({ id: 'new-segment' })),
    },
    pharmacySale: {
      groupBy: vi.fn(async () => [
        {
          customerId: 'customer-a',
          _count: { _all: 2 },
          _max: { completedAt: new Date('2026-10-01T07:00:00Z') },
        },
      ]),
    },
    pharmacyCustomerChurnScore: {
      findMany: vi.fn(async () => churnRows),
    },
    pharmacyCustomer: {
      findFirst: vi.fn(async () => ({
        id: 'customer-a',
        active: true,
        patientId: 'patient-a',
        patient: { dateOfBirth },
        whatsappOptIn: optIn,
      })),
    },
    patientConsent: {
      findFirst: vi.fn(async () => ({ granted: true, revokedAt, recordedAt: now })),
    },
    pharmacyMarketingSendPolicy: { findUnique: vi.fn(async () => policyRow) },
    pharmacyCampaignCapture: {
      count: vi.fn(
        async ({ where }) =>
          captures.filter(
            (c) =>
              (!where.campaignId || c.campaignId === where.campaignId) &&
              (!where.customerId || c.customerId === where.customerId) &&
              (!(c.capturedAt instanceof Date) ||
                !where.capturedAt ||
                (c.capturedAt >= where.capturedAt.gte &&
                  (!where.capturedAt.lte || c.capturedAt <= where.capturedAt.lte)))
          ).length
      ),
      create: vi.fn(async ({ data }) => {
        captures.push(data);
        return data;
      }),
      findMany: vi.fn(async () => captures),
    },
    pharmacyCampaignExclusion: {
      create: vi.fn(async ({ data }) => {
        exclusions.push(data);
        return data;
      }),
    },
  };
}
beforeEach(() => {
  row = campaign();
  captures = [];
  exclusions = [];
  optIn = true;
  revokedAt = null;
  dateOfBirth = null;
  catalog = [];
  templateBody = 'Visit our store. Reply STOP to opt out.';
  policyRow = null;
  churnRows = [];
  mock = database();
  db = mock as unknown as ScopedDb;
});

describe('persisted capture workflow', () => {
  it('creates a draft linked to an immutable reviewed template and stored retail rules', async () => {
    const input = {
      branchId: scope.branchId,
      name: 'Store update',
      templateId: 'template-a',
      definition: {
        version: 1 as const,
        all: [{ field: 'receiptCount' as const, operator: 'gte' as const, value: 1 }],
      },
      scheduledAt: now,
      quietHours: row.quietHours,
      frequencyCap: row.frequencyCap,
      promotesRegulatedItem: false as const,
    };
    expect(await createMarketingDraft(db, scope, input)).toMatchObject({
      status: 'DRAFT',
      segmentId: 'new-segment',
      organizationId: 'org-a',
    });
    expect(mock.pharmacyMarketingTemplate.findFirst).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-a',
        branchId: 'branch-a',
        id: 'template-a',
        channel: 'WHATSAPP',
      },
    });
  });
  it('rejects unsupported or clinical segment fields', () => {
    for (const field of ['medicine', 'otcOnly', 'familyAccount']) {
      expect(
        marketingDraftInput.safeParse({
          branchId: 'branch-a',
          name: 'a',
          templateId: 't',
          definition: { version: 1, all: [{ field, operator: 'eq', value: 1 }] },
          scheduledAt: now,
          quietHours: row.quietHours,
          frequencyCap: row.frequencyCap,
          promotesRegulatedItem: false,
        }).success
      ).toBe(false);
    }
  });
  it('requires draft state for owner approval', async () => {
    await expect(approveMarketingCampaign(db, scope, row.id, now)).rejects.toThrow('Only a draft');
    row.status = 'DRAFT';
    expect(await approveMarketingCampaign(db, scope, row.id, now)).toEqual({ status: 'APPROVED' });
    expect(row.ownerApprovedByUserId).toBe('owner-a');
  });
  it('previews without writes and captures once with the stable key', async () => {
    expect(await previewMarketingCampaign(db, scope, row.id, now)).toMatchObject({ prepared: 1 });
    expect(captures).toEqual([]);
    expect(mock.$queryRaw).not.toHaveBeenCalled();
    expect(await captureMarketingCampaign(db, scope, row.id, now)).toMatchObject({
      prepared: 1,
      replay: false,
    });
    expect(captures).toEqual([
      expect.objectContaining({
        idempotencyKey: 'marketing:campaign-a:customer-a:v1',
        channel: 'WHATSAPP',
        capturedAt: now,
      }),
    ]);
    expect(mock.$queryRaw).toHaveBeenCalledTimes(3);
    expect(await captureMarketingCampaign(db, scope, row.id, now)).toMatchObject({
      prepared: 1,
      replay: true,
    });
    expect(captures).toHaveLength(1);
  });
  it('excludes a customer who opts out after the preview', async () => {
    expect(await previewMarketingCampaign(db, scope, row.id, now)).toMatchObject({ prepared: 1 });
    optIn = false;
    expect(await captureMarketingCampaign(db, scope, row.id, now)).toMatchObject({
      prepared: 0,
      exclusions: { OPTED_OUT: 1 },
    });
    expect(captures).toEqual([]);
  });
  it('uses completed receipts without returns and selects no clinical lines', async () => {
    await previewMarketingCampaign(db, scope, row.id, now);
    expect(mock.pharmacySale.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ['customerId'],
        where: {
          organizationId: 'org-a',
          branchId: 'branch-a',
          customerId: { not: null },
          status: 'COMPLETED',
          completedAt: { lte: now },
          returns: { none: {} },
        },
      })
    );
  });
  it.each([false, null])(
    'excludes global consent %s despite granted purpose consent',
    async (value) => {
      optIn = value;
      await captureMarketingCampaign(db, scope, row.id, now);
      expect(captures).toEqual([]);
      expect(exclusions[0]).toMatchObject({ reason: value === false ? 'OPTED_OUT' : 'NO_CONSENT' });
      expect(mock.patientConsent.findFirst).not.toHaveBeenCalled();
    }
  );
  it('reads latest MARKETING/WHATSAPP consent and honors revocation', async () => {
    revokedAt = now;
    expect(await marketingConsent(db, scope, 'customer-a', now)).toBe('OPTED_OUT');
    expect(mock.patientConsent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: 'org-a',
          patientId: 'patient-a',
          purpose: 'MARKETING',
          channel: 'WHATSAPP',
        },
        orderBy: [{ version: 'desc' }, { id: 'asc' }],
      })
    );
  });
  it('applies persisted caps across campaigns and branches', async () => {
    captures.push({
      campaignId: 'other-campaign',
      branchId: 'other-branch',
      customerId: 'customer-a',
    });
    expect(await captureMarketingCampaign(db, scope, row.id, now)).toMatchObject({
      prepared: 0,
      exclusions: { FREQUENCY_CAP: 1 },
    });
    expect(mock.pharmacyCampaignCapture.count).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-a',
        customerId: 'customer-a',
        channel: 'WHATSAPP',
        capturedAt: { gte: new Date('2026-09-29T07:00:00Z') },
      },
    });
  });
  it('checks workspace timezone, due time, approval, and regulatory gate', async () => {
    await expect(
      captureMarketingCampaign(db, scope, row.id, new Date('2026-10-06T18:00:00Z'))
    ).rejects.toThrow('quiet hours');
    row.scheduledAt = new Date('2026-10-07T07:00:00Z');
    await expect(captureMarketingCampaign(db, scope, row.id, now)).rejects.toThrow('not due');
    row.scheduledAt = now;
    row.status = 'DRAFT';
    await expect(captureMarketingCampaign(db, scope, row.id, now)).rejects.toThrow(
      'Owner approval'
    );
    row.status = 'APPROVED';
    row.promotesRegulatedItem = true;
    await expect(captureMarketingCampaign(db, scope, row.id, now)).rejects.toThrow('Regulated');
    expect(captures).toEqual([]);
  });
  it('reads quiet hours in UTC for a stored zone Intl refuses, instead of throwing', () => {
    const refused = { ...scope, timezone: 'PKT' };
    // 23:00 UTC is inside the 22:00-08:00 quiet hours; 12:00 UTC is not.
    expect(() =>
      requireCaptureWindow(campaign() as never, refused, new Date('2026-10-06T23:00:00Z'))
    ).toThrow('quiet hours');
    expect(() =>
      requireCaptureWindow(campaign() as never, refused, new Date('2026-10-06T12:00:00Z'))
    ).not.toThrow();
  });
  it('fails before mutation when the bounded audience is exceeded', async () => {
    mock.pharmacySale.groupBy.mockResolvedValue(
      Array.from({ length: 501 }, (_, index) => ({
        customerId: `customer-${index}`,
        _count: { _all: 1 },
        _max: { completedAt: now },
      }))
    );
    await expect(captureMarketingCampaign(db, scope, row.id, now)).rejects.toThrow('500-customer');
    expect(captures).toEqual([]);
  });
});

describe('marketing age eligibility', () => {
  it.each([
    ['2010-03-01', '2028-02-29T12:00:00Z', 'UNDER_18'],
    ['2010-03-01', '2028-03-01T00:00:00Z', null],
    ['2010-02-28', '2028-02-29T12:00:00Z', null],
    ['2008-02-29', '2026-02-28T12:00:00Z', 'UNDER_18'],
    ['2008-02-29', '2026-03-01T00:00:00Z', null],
    // Workspace is Asia/Karachi (UTC+5): the birthday starts at 19:00Z the day before.
    ['2008-10-07', '2026-10-06T18:59:59Z', 'UNDER_18'],
    ['2008-10-07', '2026-10-06T19:00:00Z', null],
    ['2008-10-06', '2026-10-06T00:00:00Z', null],
  ])('checks birthday %s on %s', async (birth, timestamp, expected) => {
    dateOfBirth = new Date(birth);
    const at = new Date(timestamp);
    mock.patientConsent.findFirst.mockResolvedValue({
      granted: true,
      revokedAt: null,
      recordedAt: at,
    });
    expect(await marketingConsent(db, scope, 'customer-a', at)).toBe(expected);
  });

  it('excludes a customer known to be under 18 before reading consent', async () => {
    dateOfBirth = new Date('2010-01-01');
    expect(await marketingConsent(db, scope, 'customer-a', now)).toBe('UNDER_18');
    expect(mock.patientConsent.findFirst).not.toHaveBeenCalled();
  });
});

describe('DEV-29 WhatsApp compliance linter at approval and send time', () => {
  const template = {
    branchId: scope.branchId,
    name: 'Store update',
    reviewed: true as const,
  };
  it('blocks a template naming a catalogue brand, including an Urdu transliteration', async () => {
    catalog = ['Zyrtecin 10mg Tablet'];
    for (const body of [
      'Zyrtecin is back in our store. Reply STOP to opt out.',
      'Zyrtecen is back in our store. Reply STOP to opt out.',
      'زائرٹیسن اب دستیاب ہے۔ Reply STOP to opt out.',
    ]) {
      const error = await approveMarketingTemplate(db, scope, { ...template, body }).catch(
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(WhatsAppComplianceError);
      expect((error as WhatsAppComplianceError).result).toMatchObject({
        outcome: 'BLOCK',
        linterVersion: 'wa-compliance-lint-v2',
      });
      expect((error as WhatsAppComplianceError).subject).toBe('MARKETING_TEMPLATE');
    }
    expect(mock.pharmacyMarketingTemplate.create).not.toHaveBeenCalled();
  });
  it.each([
    'Welcome to our store. Stop by today.',
    'Welcome to our store. Reply STOP.',
    'Welcome to our store. Do not reply STOP to opt out.',
    'Welcome to our store. STOP لکھ کر جواب دیں۔',
    'ہمارے اسٹور میں خوش آمدید۔ Reply STOP to opt out.',
    'Welcome back {customer_name}. Reply STOP to opt out.',
    'Save 90% on everything. Reply STOP to opt out.',
    'Get a free item today. Reply STOP to opt out.',
    'Save 200 rupees today. Reply STOP to opt out.',
    'Save $50 today. Reply STOP to opt out.',
    'آج ۲۰۰ روپے بچائیں۔ STOP لکھ کر جواب دیں۔',
    'تمام دوائیوں پر خصوصی رعایت ہے۔ STOP لکھ کر جواب دیں۔',
    'تمام دوائیوں کی فہرست۔ STOP لکھ کر جواب دیں۔',
  ])('does not persist unsafe reviewed text: %s', async (body) => {
    await expect(approveMarketingTemplate(db, scope, { ...template, body })).rejects.toThrow();
    expect(mock.pharmacyMarketingTemplate.create).not.toHaveBeenCalled();
  });

  it('accepts a complete Urdu retail notice and opt-out', async () => {
    const body = 'ہمارے اسٹور میں خوش آمدید۔ STOP لکھ کر جواب دیں۔';
    expect(await approveMarketingTemplate(db, scope, { ...template, body })).toMatchObject({
      body,
      compliance: { outcome: 'PASS' },
    });
  });

  it('approves generic retail copy and returns the pass result', async () => {
    catalog = ['Zyrtecin 10mg Tablet'];
    expect(
      await approveMarketingTemplate(db, scope, {
        ...template,
        body: 'Our store has new opening hours. Reply STOP to opt out.',
      })
    ).toMatchObject({ id: 'template-new', compliance: { outcome: 'PASS' } });
  });
  it('re-checks an approved template against the current catalogue before capture', async () => {
    templateBody = 'Ask about Glowmax at our store. Reply STOP to opt out.';
    catalog = ['Glowmax Cream 30g'];
    await expect(captureMarketingCampaign(db, scope, 'campaign-a', now)).rejects.toMatchObject({
      subject: 'MARKETING_CAMPAIGN',
      subjectId: 'campaign-a',
      result: { outcome: 'BLOCK' },
    });
    expect(captures).toHaveLength(0);
    expect(mock.pharmacyCampaign.update).not.toHaveBeenCalled();
  });
});

describe('organization marketing send policy (DEV-24)', () => {
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
  beforeEach(() => {
    // A generous campaign cap isolates the organization-wide weekly/monthly caps.
    row.frequencyCap = { max: 10, windowDays: 90 };
  });
  it('applies the default 1-per-week cap across campaigns', async () => {
    captures.push({ campaignId: 'other', customerId: 'customer-a', capturedAt: daysAgo(3) });
    expect(await captureMarketingCampaign(db, scope, row.id, now)).toMatchObject({
      prepared: 0,
      exclusions: { FREQUENCY_CAP: 1 },
    });
  });
  it('applies the default 2-per-month cap even when the week is clear', async () => {
    captures.push(
      { campaignId: 'one', customerId: 'customer-a', capturedAt: daysAgo(10) },
      { campaignId: 'two', customerId: 'customer-a', capturedAt: daysAgo(20) }
    );
    expect(await captureMarketingCampaign(db, scope, row.id, now)).toMatchObject({
      prepared: 0,
      exclusions: { FREQUENCY_CAP: 1 },
    });
  });
  it('allows a second message this month once a week has passed', async () => {
    captures.push({ campaignId: 'one', customerId: 'customer-a', capturedAt: daysAgo(10) });
    expect(await previewMarketingCampaign(db, scope, row.id, now)).toMatchObject({ prepared: 1 });
  });
  it('reads configured caps instead of the defaults', async () => {
    policyRow = { weeklyMax: 2, monthlyMax: 4 };
    captures.push({ campaignId: 'one', customerId: 'customer-a', capturedAt: daysAgo(3) });
    expect(await previewMarketingCampaign(db, scope, row.id, now)).toMatchObject({ prepared: 1 });
  });
  it.each([
    ['2026-10-06T17:00:00Z', true], // 22:00 PKT
    ['2026-10-06T03:30:00Z', true], // 08:30 PKT: campaign window open, policy quiet
    ['2026-10-06T04:00:00Z', false], // 09:00 PKT
    ['2026-10-06T16:59:00Z', false], // 21:59 PKT
  ])('enforces default 22:00-09:00 PKT quiet hours at %s', async (at, quiet) => {
    row.scheduledAt = new Date('2026-10-01T00:00:00Z');
    mock.patientConsent.findFirst.mockResolvedValue({
      granted: true,
      revokedAt: null,
      recordedAt: row.scheduledAt,
    });
    const run = captureMarketingCampaign(db, scope, row.id, new Date(at));
    if (quiet) await expect(run).rejects.toThrow('quiet hours');
    else await expect(run).resolves.toMatchObject({ prepared: 1 });
  });
  it('refuses preview and capture while sending is auto-paused', async () => {
    policyRow = { pausedAt: now, pauseReason: 'QUALITY_DROP' };
    await expect(previewMarketingCampaign(db, scope, row.id, now)).rejects.toThrow('paused');
    await expect(captureMarketingCampaign(db, scope, row.id, now)).rejects.toThrow('paused');
    expect(captures).toEqual([]);
  });
});

describe('nightly churn score segment rule', () => {
  const churnRule = (operator: 'gte' | 'lte', value: number) => {
    mock.pharmacyMarketingSegment.findFirst.mockResolvedValue({
      definition: { version: 1, all: [{ field: 'churnScore', operator, value }] },
    });
  };
  const draft = (value: number) => ({
    branchId: 'branch-a',
    name: 'Win back',
    templateId: 'template-a',
    definition: { version: 1, all: [{ field: 'churnScore', operator: 'gte', value }] },
    scheduledAt: now,
    quietHours: row.quietHours,
    frequencyCap: row.frequencyCap,
    promotesRegulatedItem: false,
  });

  it('accepts churn score rules from 0 to 100 only', () => {
    expect(marketingDraftInput.safeParse(draft(70)).success).toBe(true);
    expect(marketingDraftInput.safeParse(draft(101)).success).toBe(false);
  });

  it('targets customers by their stored branch churn score', async () => {
    churnRule('gte', 70);
    churnRows = [{ customerId: 'customer-a', score: 82 }];
    expect(await previewMarketingCampaign(db, scope, row.id, now)).toMatchObject({ prepared: 1 });
    expect(mock.pharmacyCustomerChurnScore.findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-a', branchId: 'branch-a', customerId: { in: ['customer-a'] } },
      select: { customerId: true, score: true },
    });
    churnRows = [{ customerId: 'customer-a', score: 40 }];
    expect(await previewMarketingCampaign(db, scope, row.id, now)).toMatchObject({ prepared: 0 });
  });

  it('never matches a customer without a nightly score', async () => {
    churnRule('lte', 100);
    expect(await previewMarketingCampaign(db, scope, row.id, now)).toMatchObject({ prepared: 0 });
  });

  it('does not read churn scores for rules that do not use them', async () => {
    await previewMarketingCampaign(db, scope, row.id, now);
    expect(mock.pharmacyCustomerChurnScore.findMany).not.toHaveBeenCalled();
  });
});
