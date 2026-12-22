import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import * as pharmacyReports from '@/lib/ai/tools/pharmacy-reports';
import { assistantToolChoice, buildAssistantTools, type AssistantContext } from '@/lib/ai/tools';
import { assistantSystemPrompt } from '@/lib/ai/prompt';
import { can } from '@/lib/abac';
import { MODULE_CATALOG } from '@/lib/module-catalog';
import { ALL_VERTICALS } from '@/lib/vertical-catalog';

vi.mock('@/lib/tenancy/scoped-db', () => ({
  createTenantDb: () => ({
    organization: { findUnique: vi.fn().mockResolvedValue({ vertical: 'RESTAURANT' }) },
  }),
}));

vi.mock('@/lib/abac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/abac')>()),
  can: vi.fn().mockResolvedValue(false),
}));

const ctx = {
  organizationId: 'org_test',
  userId: 'user_test',
  role: 'EMPLOYEE',
  vertical: 'AGENCY',
  enabledModules: MODULE_CATALOG.map(({ key }) => key),
} satisfies AssistantContext;
const adminCtx: AssistantContext = { ...ctx, role: 'ADMIN' };

describe('assistant tool routing', () => {
  it('preserves entitled Agency routing and employee/admin differences', () => {
    expect(buildAssistantTools(ctx, { hint: 'change the company logo' })).toEqual({});
    const employee = buildAssistantTools(ctx, { hint: 'I want to take leave next Monday' });
    expect(employee).toHaveProperty('requestLeave');
    expect(employee.requestLeave.needsApproval).toBe(true);
    expect(assistantToolChoice()).toBe('auto');
    const question = buildAssistantTools(ctx, { hint: 'How do I take leave?' });
    expect(question.requestLeave.needsApproval).toBe(true);
    expect(buildAssistantTools(ctx, { hint: 'show revenue and profit' })).toEqual({});
    expect(buildAssistantTools(adminCtx, { hint: 'show revenue and profit' })).toHaveProperty(
      'getFinanceSummary'
    );
    expect(buildAssistantTools(ctx)).toHaveProperty('createTask');
    expect(buildAssistantTools(ctx)).not.toHaveProperty('askPharmacyReports');
  });

  it.each(ALL_VERTICALS)(
    'offers licensed shared tools and only the matching operational reports for %s',
    (vertical) => {
      const tools = buildAssistantTools({ ...adminCtx, vertical });
      for (const name of [
        'getFinanceSummary',
        'listProjects',
        'createTask',
        'listClients',
        'getOverview',
        'globalSearch',
        'getTeamMember',
        'searchNotes',
        'getNote',
        'createNote',
        'updateNote',
        'deleteNote',
        'setNoteShares',
      ])
        expect(tools).toHaveProperty(name);
      expect(tools).toHaveProperty('requestLeave');
      expect(tools).toHaveProperty('listChannels');
      expect('askPharmacyReports' in tools).toBe(vertical === 'PHARMACY');
      expect('askPharmacyBusinessInsights' in tools).toBe(vertical === 'PHARMACY');
      expect('askRestaurantReports' in tools).toBe(vertical === 'RESTAURANT');
    }
  );

  it.each([undefined, null, 'UNKNOWN', 'agency', 'CATERING'])(
    'fails closed for vertical %s',
    (vertical) => {
      const tools = buildAssistantTools({ ...adminCtx, vertical } as AssistantContext);
      expect(tools).not.toHaveProperty('listProjects');
      expect(tools).not.toHaveProperty('getFinanceSummary');
      expect(tools).not.toHaveProperty('askPharmacyReports');
      expect(tools).not.toHaveProperty('askPharmacyBusinessInsights');
      expect(tools).not.toHaveProperty('askRestaurantReports');
      expect(tools).toHaveProperty('listChannels');
    }
  );

  it('removes disabled modules from core, full continuation', () => {
    for (const vertical of ALL_VERTICALS) {
      const scope = { ...adminCtx, vertical, enabledModules: [] };
      expect(buildAssistantTools(scope)).toEqual({});
      expect(buildAssistantTools(scope, { hint: 'tasks staff chat pharmacy leave' })).toEqual({});
    }
    expect(assistantToolChoice()).toBe('auto');
    expect(buildAssistantTools({ ...adminCtx, enabledModules: ['hr'] })).not.toHaveProperty(
      'getTeamMember'
    );
  });

  const noteToolNames = [
    'searchNotes',
    'getNote',
    'createNote',
    'updateNote',
    'deleteNote',
    'setNoteShares',
  ];

  it.each<[string, string, string[]]>([
    ['full-set routing', '', noteToolNames],
    ['client-aware Notes routing', 'find the Acme note', noteToolNames],
    ['core-tool routing', 'show my tasks', ['searchNotes']],
  ])('supports standalone Notes through %s', (_route, hint, expectedNoteTools) => {
    const disabled = buildAssistantTools(
      { ...ctx, enabledModules: ['projects', 'clients'] },
      { hint }
    );
    for (const name of noteToolNames) expect(disabled).not.toHaveProperty(name);
    const entitledTools = buildAssistantTools({ ...ctx, enabledModules: ['notes'] }, { hint });
    expect(Object.keys(entitledTools).filter((name) => noteToolNames.includes(name))).toEqual(
      expectedNoteTools
    );
  });

  it.each(ALL_VERTICALS)(
    'routes each standalone license in %s without enabling mixed reads',
    (vertical) => {
      const domains = [
        ['finance', 'getFinanceSummary'],
        ['projects', 'listProjects'],
        ['clients', 'listClients'],
        ['meetings', 'listMeetings'],
        ['notes', 'searchNotes'],
      ] as const;
      for (const [key] of domains) {
        const tools = buildAssistantTools({ ...adminCtx, vertical, enabledModules: [key] });
        for (const [module, name] of domains) expect(name in tools).toBe(module === key);
        expect(tools).not.toHaveProperty('globalSearch');
        expect(tools).not.toHaveProperty('getOverview');
      }
      const employee = buildAssistantTools({ ...ctx, vertical, enabledModules: ['finance'] });
      expect(employee).not.toHaveProperty('getFinanceSummary');
      expect(employee).not.toHaveProperty('createInvoice');
    }
  );

  it('rechecks live administrator access on finance and mixed queries before reading data', async () => {
    const tools = buildAssistantTools({ ...adminCtx, vertical: 'RESTAURANT' });
    const options = { toolCallId: 'test', messages: [], context: {} };
    for (const name of [
      'getFinanceSummary',
      'createInvoice',
      'getClient',
      'getOverview',
      'createClient',
    ]) {
      await expect(tools[name].execute!({}, options)).resolves.toEqual({
        error: 'Administrator access is required.',
      });
    }
  });

  it('retains execute authorization on pharmacy reports', async () => {
    const tools = buildAssistantTools({
      ...ctx,
      vertical: 'PHARMACY',
      enabledModules: ['pharmacy-reports'],
    });
    const result = await tools.askPharmacyReports.execute!(
      { metricKeys: ['unsupported'] },
      { toolCallId: 'test', messages: [], context: {} }
    );
    expect(result).toMatchObject({ kind: 'refusal' });
  });

  it('sanitizes thrown execute errors without logging sensitive payloads', async () => {
    vi.mocked(can).mockRejectedValueOnce(
      Object.assign(new Error('secret patient payload'), { name: 'secret user@example.invalid' })
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tools = buildAssistantTools({
      ...ctx,
      vertical: 'PHARMACY',
      enabledModules: ['pharmacy-reports'],
    });
    const result = await tools.askPharmacyReports.execute!(
      { metricKeys: ['unsupported'] },
      { toolCallId: 'test', messages: [], context: {} }
    );
    expect(result).toEqual({ error: 'This action is currently unavailable. Please try again.' });
    expect(log.mock.calls).toEqual([['ASSISTANT_TOOL_EXECUTION_FAILED']]);
    log.mockRestore();
  });

  it.each([
    'show pharmacy sales and margin',
    'gross margin comparison',
    'compare this month with last month',
    'repeat purchases',
    'retention cohort',
    'what about that?',
    '',
  ])('keeps real Pharmacy reports discoverable for %j', (hint) => {
    const tools = buildAssistantTools(
      { ...adminCtx, vertical: 'PHARMACY', enabledModules: ['pharmacy-reports'] },
      { hint }
    );
    expect(Object.keys(tools).sort()).toEqual([
      'askPharmacyBusinessInsights',
      'askPharmacyFinanceInsights',
      'askPharmacyOwnerQuestion',
      'askPharmacyReports',
    ]);
    expect(buildAssistantTools(adminCtx, { hint })).not.toHaveProperty(
      'askPharmacyBusinessInsights'
    );
  });

  it.each([
    'settled sales and refunds',
    'upcoming Catering events',
    'POS backlog',
    'what about that?',
    '',
  ])('discovers Restaurant reports with core entitlement for %j', (hint) => {
    const scope: AssistantContext = {
      ...ctx,
      vertical: 'RESTAURANT',
      enabledModules: ['restaurant-core'],
    };
    expect(Object.keys(buildAssistantTools(scope, { hint }))).toEqual(['askRestaurantReports']);
    expect(
      buildAssistantTools(
        { ...scope, enabledModules: ['restaurant-pos', 'restaurant-catering'] },
        { hint }
      )
    ).toEqual({});
  });

  it.each(['margin', 'retention', 'Catering', 'do it', ''])(
    'cannot restore disabled vertical reports through hint or full continuation %j',
    (hint) => {
      for (const vertical of ALL_VERTICALS) {
        const tools = buildAssistantTools(
          { ...adminCtx, vertical, enabledModules: ['chat'] },
          { hint }
        );
        expect(tools).toHaveProperty('listChannels');
        expect(tools).not.toHaveProperty('askRestaurantReports');
        expect(tools).not.toHaveProperty('askPharmacyReports');
        expect(tools).not.toHaveProperty('askPharmacyBusinessInsights');
        expect(tools).not.toHaveProperty('getFinanceSummary');
      }
    }
  );

  it('retains role and permission denials in both real report executions', async () => {
    const options = { toolCallId: 'test', messages: [], context: {} };
    const pharmacy = buildAssistantTools(
      { ...ctx, vertical: 'PHARMACY', enabledModules: ['pharmacy-reports'] },
      { hint: 'margin retention' }
    );
    expect(
      await pharmacy.askPharmacyBusinessInsights.execute!(
        { report: 'margin_comparison', branch: 'forged', from: '2026-09-01', to: '2026-09-02' },
        options
      )
    ).toMatchObject({ kind: 'refusal' });
    const restaurant = buildAssistantTools(
      { ...ctx, vertical: 'RESTAURANT', enabledModules: ['restaurant-core', 'restaurant-pos'] },
      { hint: 'revenue' }
    );
    expect(
      await restaurant.askRestaurantReports.execute!(
        { report: 'settled_sales', branch: 'forged', from: '2026-09-01', to: '2026-09-02' },
        options
      )
    ).toMatchObject({ kind: 'refusal' });
  });

  it('guides only exposed real reports and preserves reporting limits', () => {
    const prompt = assistantSystemPrompt({ vertical: 'PHARMACY' }, [
      'askPharmacyReports',
      'askPharmacyBusinessInsights',
    ]);
    expect(prompt).toContain('direct aggregate metric');
    expect(prompt).toContain('cohort numerator/denominator');
    expect(prompt).toContain('not zero');
    expect(prompt).toContain('Never claim confirmed customer churn');
    expect(prompt).toContain('Give no clinical advice');
    const restaurant = assistantSystemPrompt({ vertical: 'RESTAURANT' }, ['askRestaurantReports']);
    expect(restaurant).toContain('business-date period');
    expect(restaurant).toContain('unknown is not zero');
    expect(restaurant).not.toContain('Use askPharmacy');
  });

  it('describes actual type and only exposed capabilities without broad role promises', () => {
    for (const vertical of ALL_VERTICALS) {
      const scope = { ...adminCtx, vertical, enabledModules: ['chat'] };
      const tools = buildAssistantTools(scope);
      const prompt = assistantSystemPrompt(scope, Object.keys(tools));
      expect(prompt).toContain(vertical);
      expect(prompt).toContain(Object.keys(tools).join(', '));
      expect(prompt).not.toContain('getFinanceSummary');
      expect(prompt).not.toContain('operate everything');
      expect(prompt).not.toContain('consultancy firm');
    }
    expect(assistantSystemPrompt({})).toContain('unverified business type');
  });
});

describe('composed Pharmacy selection guards', () => {
  it('applies the chosen language to the selected tool descriptions without changing access', () => {
    const subject: AssistantContext = { ...adminCtx, vertical: 'PHARMACY' };
    for (const [hint, name] of [
      ['finance', 'askPharmacyFinanceInsights'],
      ['work packs', 'askPharmacyWorkPacks'],
    ]) {
      const urdu = buildAssistantTools(subject, { hint, locale: 'ur' });
      const english = buildAssistantTools(subject, { hint, locale: 'en' });
      expect(Object.keys(urdu)).toEqual(Object.keys(english));
      expect(urdu[name].description).toContain('in Urdu script');
      expect(english[name].description).toContain('in Latin script');
    }
  });

  it.each(['ur', 'en'] as const)(
    'keeps provider tools intact and descriptions lazy for %s',
    (locale) => {
      const inputSchema = z.object({});
      const outputSchema = z.string();
      const metadata = { source: 'fixture' };
      const description = vi.fn(() => 'Report.');
      const builder = vi.spyOn(pharmacyReports, 'buildPharmacyReportTools').mockReturnValueOnce({
        providerReport: {
          type: 'provider',
          id: 'fixture.report',
          isProviderExecuted: true,
          args: { limit: 1 },
          supportsDeferredResults: true,
          metadata,
          inputSchema,
          outputSchema,
        },
        localReport: {
          type: 'dynamic',
          description,
          metadata,
          inputSchema,
          outputSchema,
          needsApproval: true,
        },
      });
      try {
        const tools = buildAssistantTools({ ...adminCtx, vertical: 'PHARMACY' }, { locale });
        expect(tools.providerReport).not.toHaveProperty('description');
        expect(tools.providerReport).toMatchObject({
          id: 'fixture.report',
          args: { limit: 1 },
          supportsDeferredResults: true,
          metadata,
        });
        expect(tools.localReport.inputSchema).toBe(inputSchema);
        expect(tools.localReport.metadata).toBe(metadata);
        expect(tools.localReport.needsApproval).toBe(true);
        expect(description).not.toHaveBeenCalled();
        const describeReport = tools.localReport.description;
        if (typeof describeReport !== 'function')
          throw new Error('Expected a lazy tool description');
        const options = { context: { branch: 'fixture' } };
        expect(describeReport(options)).toContain(
          locale === 'ur'
            ? 'Report. Summarize results in Urdu script'
            : 'Report. Summarize results in Latin script'
        );
        expect(description).toHaveBeenCalledWith(options);
      } finally {
        builder.mockRestore();
      }
    }
  );

  it.each(['ADMIN', 'EMPLOYEE'] as const)(
    'restricts finance and explicit work-pack selection for %s',
    (role) => {
      const subject: AssistantContext = { ...ctx, role, vertical: 'PHARMACY' };
      for (const hint of ['', 'pharmacy', 'finance']) {
        const tools = buildAssistantTools(subject, { hint });
        expect(tools).not.toHaveProperty('askPharmacyWorkPacks');
        expect('askPharmacyFinanceInsights' in tools).toBe(role === 'ADMIN');
        expect('askPharmacyOwnerQuestion' in tools).toBe(role === 'ADMIN');
      }
      for (const hint of ['work packs', 'supplier credit follow-up']) {
        expect(buildAssistantTools(subject, { hint })).toHaveProperty('askPharmacyWorkPacks');
      }
      expect(
        buildAssistantTools({ ...subject, enabledModules: [] }, { hint: 'work packs' })
      ).not.toHaveProperty('askPharmacyWorkPacks');
    }
  );
});

describe('Pharmacy cash-close check selection (#728)', () => {
  it.each([
    'any anomaly in yesterday’s cash close?',
    'why was the drawer short',
    'too many refunds and voids today',
  ])('offers the owner the read-only check for %j', (hint) => {
    const tools = buildAssistantTools({ ...adminCtx, vertical: 'PHARMACY' }, { hint });
    expect(tools).toHaveProperty('askPharmacyCashCloseCheck');
  });

  it('keeps it from staff, other verticals, unrelated hints and the full set', () => {
    const hint = 'check the cash close';
    expect(buildAssistantTools({ ...ctx, vertical: 'PHARMACY' }, { hint })).not.toHaveProperty(
      'askPharmacyCashCloseCheck'
    );
    for (const vertical of ['AGENCY', 'RESTAURANT'] as const)
      expect(buildAssistantTools({ ...adminCtx, vertical }, { hint })).not.toHaveProperty(
        'askPharmacyCashCloseCheck'
      );
    for (const other of ['show pharmacy sales and margin', ''])
      expect(
        buildAssistantTools({ ...adminCtx, vertical: 'PHARMACY' }, { hint: other })
      ).not.toHaveProperty('askPharmacyCashCloseCheck');
    expect(
      buildAssistantTools(
        { ...adminCtx, vertical: 'PHARMACY', enabledModules: ['pharmacy-counter'] },
        { hint }
      )
    ).not.toHaveProperty('askPharmacyCashCloseCheck');
  });

  it('guides the model only when the check is exposed', () => {
    const prompt = assistantSystemPrompt({ vertical: 'PHARMACY' }, ['askPharmacyCashCloseCheck']);
    expect(prompt).toContain('never proof of theft or misconduct');
    expect(assistantSystemPrompt({ vertical: 'PHARMACY' }, [])).not.toContain(
      'askPharmacyCashCloseCheck'
    );
  });
});
