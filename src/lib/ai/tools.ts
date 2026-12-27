/**
 * The DevFathom assistant's toolset — the assembly point.
 *
 * The tools live in `src/lib/ai/tools/<domain>.ts`, one file per product area,
 * built against the shared `AssistantHelpers` foundation in `context.ts`. This
 * module:
 *   1. builds the per-request helper bundle from the acting user,
 *   2. SELECTS a relevant subset of tools for the request (see below),
 *   3. wraps each `execute` in try/catch so a thrown tool becomes a clean
 *      `{ error }` instead of the SDK's masked "An error occurred."
 *
 * COST CONTROL — tool selection.
 * The full operator has ~96 tools. Sending every tool's schema on every request
 * (and re-sending it on every step of a multi-step run) is the dominant token
 * cost. So we only send: a small always-on CORE of high-frequency reads, plus
 * the tools of the domain(s) the user's latest message is about (keyword-routed).
 * A typical question ships ~16 tools instead of 96; a focused write intent adds
 * one domain. If no hint is given we fall back to the full set (used by tests).
 *
 * Role-based exposure still happens INSIDE each domain builder (admin/HR tools
 * are only created when the capability holds; finance is empty for non-admins),
 * so selection never widens permissions — it only narrows what's offered.
 */
import {
  assistantModuleGranted,
  assistantVertical,
  createAssistantHelpers,
  type AssistantContext,
  type ToolSet,
} from '@/lib/ai/context';
import { resolveApprovalTargets } from './approval-targets';
import { writeScope } from './approval-scope';
import type { AssistantReplyLocale } from './reply-locale';
import { buildPeopleTools } from '@/lib/ai/tools/people';
import { buildResignationsTools } from '@/lib/ai/tools/resignations';
import { buildProjectsTools } from '@/lib/ai/tools/projects';
import { buildTasksTools } from '@/lib/ai/tools/tasks';
import { buildClientsTools } from '@/lib/ai/tools/clients';
import { buildFinanceTools } from '@/lib/ai/tools/finance';
import { buildChatTools } from '@/lib/ai/tools/chat';
import { buildNotesTools } from '@/lib/ai/tools/notes';
import { buildMeetingsTools } from '@/lib/ai/tools/meetings';
import { buildInsightsTools } from '@/lib/ai/tools/insights';
import { buildPharmacyReportTools } from '@/lib/ai/tools/pharmacy-reports';
import { buildRestaurantReportTools } from '@/lib/ai/tools/restaurant-reports';
import { withActionLedger, type ActionLedgerContext } from '@/lib/ai/action-ledger';
import {
  SUPPORT_REFUSED_ASSISTANT_TOOLS,
  SUPPORT_SESSION_REFUSED_MESSAGE,
} from '@/lib/tenancy/support-session-rule';
import { recordSupportSessionRefusal } from '@/server/support-session-refusal';

export type { AssistantContext } from '@/lib/ai/context';

type Domain =
  | 'insights'
  | 'people'
  | 'resignations'
  | 'projects'
  | 'tasks'
  | 'clients'
  | 'finance'
  | 'chat'
  | 'notes'
  | 'meetings'
  | 'pharmacyReports'
  | 'restaurantReports';

// High-frequency READ tools that answer most questions — always offered, so a
// plain question rarely needs a domain bundle loaded at all.
const CORE_TOOLS = new Set([
  // Small, read-only vertical entry points also handle ambiguous follow-ups.
  // The registry gates below apply before these names can be selected.
  'askRestaurantReports',
  'askPharmacyReports',
  'askPharmacyBusinessInsights',
  'askPharmacyFinanceInsights',
  'askPharmacyOwnerQuestion',
  // Hint-gated below; listed here so a close/void/refund question finds it
  // without adding a route that would displace the default write domains.
  'askPharmacyCashCloseCheck',
  'getOverview',
  'globalSearch',
  'getRecentActivity',
  'listTeam',
  'getTeamMember',
  'getLeaveOverview',
  'listProjects',
  'getProject',
  'findProjectsBehindSchedule',
  'searchTasks',
  'listMyTasks',
  'findOverdueTasks',
  'listClients',
  'listMeetings',
  'searchNotes',
  'listChannels',
]);

const UNSUPPORTED_TOOL_INTENT =
  /\b(?:company )?(?:logo|branding|theme)\b|\bexport\b.{0,80}\b(?:database|csv|download)\b/i;
const FINANCE_INTENT =
  /\b(?:invoic(?:e[sd]?|ing)|income|revenues?|profits?|expenses?|transactions?|p&l|pnl|budgets?|paid(?!\s+(?:sick\s+|annual\s+)?(?:leave|vacation|time off|holidays?))|ow(?:e[sd]?|ing)|financ(?:e[s]?|ial|ing)|money|billing|bills?|payments?|cash|margins?)\b|اخراجات|خرچ|آمدنی|منافع|انوائس|ادائیگی/i;
const PHARMACY_REPORT_INTENT =
  /pharmacy|medicine|stock signal|expiry|quarantine|recall|pharmacist|dispensing|supplier claim|khata|lost demand|فروخت|سٹاک|کھاتہ|نہ مل/i;
const PHARMACY_WORK_PACK_INTENT =
  /\bwork[ -]?packs?\b|\bsupplier[ -]+(?:credit[ -]+)?follow[ -]?up\b|\bfollow[ -]?up\b.{0,40}\bsupplier(?:s|[ -]+credits?)?\b|\b(?:outstanding|unmatched)[ -]+supplier[ -]+credits?\b/i;

// #728: the owner cash-close check is offered only on an explicit close/variance/
// refund/void question, so ordinary Pharmacy hints keep their existing tool set.
const PHARMACY_CASH_CLOSE_INTENT =
  /\b(?:cash[ -]?close|day[ -]?close|daily[ -]?close|close[ -]?variance|cash[ -]?variance|drawers?|z[ -]?reports?|voids?|voided|refunds?)\b/i;

// Leave-related questions may be informational. Offer requestLeave only to
// entitled users and keep its approval step, without forcing an action.
export function assistantToolChoice() {
  return 'auto' as const;
}

// Keyword → domain(s) whose FULL toolset (incl. writes) to load. Generous on
// purpose: a missed keyword just means a write tool isn't offered for that turn,
// and CORE still answers reads. Matched against the recent user message(s).
const ROUTES: Array<[RegExp, Domain[]]> = [
  [PHARMACY_REPORT_INTENT, ['pharmacyReports']],
  [PHARMACY_WORK_PACK_INTENT, ['pharmacyReports']],
  [FINANCE_INTENT, ['finance']],
  [
    /\btask|to-?do|kanban|checklist|\blabel|assign|comment|ticket|backlog|sprint|\bcard\b|due date|priorit|move .*to|mark .*done/i,
    ['tasks', 'projects'],
  ],
  [
    /project|milestone|deadline|deliverable|roadmap|behind schedule|\bboard\b|column/i,
    ['projects', 'tasks'],
  ],
  [/client|customer|\baccount\b|contact|vendor|prospect/i, ['clients']],
  [/\bchat\b|messag|channel|\bdm\b|conversation|slack|\bpost\b|reply|mention|announce/i, ['chat']],
  [/\bnote|\bdoc\b|document|knowledge|wiki|write.?up|memo|jot/i, ['notes']],
  [
    /meeting|schedul|calendar|\bsync\b|stand.?up|\bcall\b|appointment|agenda|1.?on.?1/i,
    ['meetings'],
  ],
  [
    /resign|\bquit\b|\bnotice\b|last day|step down|leaving the company/i,
    ['resignations', 'people'],
  ],
  [
    /lay ?off|terminate|\bfire\b|let .* go|offboard|deactivat|\bhire\b|invit|onboard|\brole\b|promot|demote|perform|\bhr\b|headcount|staff|team member|employee|profile|leave|time off|vacation|sick|\bpto\b|holiday|password/i,
    ['people'],
  ],
  [
    /audit|workload|capacity|overload|bandwidth|\bskill|who knows|who (?:on the team )?knows|who can (?:do|build|write|use|code|design)|anyone who knows|expert(?:ise)? in|behind|overdue|brief|catch me up|dashboard|stat/i,
    ['insights', 'people', 'projects', 'tasks'],
  ],
];

// When no keyword matches at all, offer the common write targets (reads are
// already covered by CORE).
const DEFAULT_DOMAINS: Domain[] = ['people', 'projects', 'tasks'];

function selectDomains(hint: string): Set<Domain> {
  const picked = new Set<Domain>();
  for (const [re, domains] of ROUTES) {
    if (re.test(hint)) domains.forEach((d) => picked.add(d));
  }
  if (picked.size === 0) DEFAULT_DOMAINS.forEach((d) => picked.add(d));
  return picked;
}

function withReplyLocale(tool: ToolSet[string], locale?: AssistantReplyLocale): ToolSet[string] {
  // The SDK forbids overriding descriptions on provider-defined tools.
  if (!locale || tool.type === 'provider') return tool;
  const suffix =
    locale === 'ur'
      ? ' Summarize results in Urdu script.'
      : ' Summarize results in Latin script (English or Roman Urdu).';
  const { description } = tool;
  return {
    ...tool,
    description:
      typeof description === 'function'
        ? (options) => description(options) + suffix
        : (description ?? '') + suffix,
  };
}

/**
 * Build the toolset for one request. `opts.hint` is the recent user text used to
 * route which domains to load; omit it (or pass empty) to get the full set.
 * `opts.ledger` puts every approval-gated write behind the confirmed-write ledger
 * (see action-ledger.ts); the assistant route always passes it.
 */
export function buildAssistantTools(
  ctx: AssistantContext,
  opts: {
    hint?: string;
    latestUserText?: string;
    locale?: AssistantReplyLocale;
    ledger?: ActionLedgerContext;
    req?: Request;
  } = {}
): ToolSet {
  const hint = (opts.hint ?? '').trim();
  const current = opts.latestUserText?.trim() || hint;
  if (current && UNSUPPORTED_TOOL_INTENT.test(current)) return {};
  const vertical = assistantVertical(ctx.vertical);
  const granted = (key: string) => assistantModuleGranted(ctx, key);
  // A revenue question can also target a licensed operational report. Its
  // own branch and capability checks still run inside the report tool.
  const pharmacyReports = vertical === 'PHARMACY' && granted('pharmacy-reports');
  const restaurantReports = vertical === 'RESTAURANT' && granted('restaurant-core');
  if (
    current &&
    !pharmacyReports &&
    !restaurantReports &&
    ctx.role !== 'ADMIN' &&
    FINANCE_INTENT.test(current) &&
    !PHARMACY_REPORT_INTENT.test(current)
  )
    return {};

  const h = createAssistantHelpers(ctx);
  // Discovery and approval continuations both use the current server snapshot.
  // Linked records are optional and checked separately by each tool.
  const projects = vertical && granted('projects');
  const insightsEnabled =
    vertical &&
    ['projects', 'clients', 'finance', 'hr', 'notes', 'meetings', 'chat', 'audit'].every(granted);
  const perDomain: Record<Domain, ToolSet> = {
    insights: insightsEnabled ? buildInsightsTools(h) : {},
    people: granted('hr') ? buildPeopleTools(h) : {},
    resignations: granted('hr') ? buildResignationsTools(h, opts.req) : {},
    projects: projects ? buildProjectsTools(h) : {},
    tasks: projects ? buildTasksTools(h) : {},
    clients: vertical && granted('clients') ? buildClientsTools(h) : {},
    finance: vertical && granted('finance') ? buildFinanceTools(h) : {},
    chat: granted('chat') ? buildChatTools(h) : {},
    notes: vertical && granted('notes') ? buildNotesTools(h) : {},
    meetings: vertical && granted('meetings') ? buildMeetingsTools(h) : {},
    pharmacyReports: pharmacyReports ? buildPharmacyReportTools(h) : {},
    restaurantReports: restaurantReports ? buildRestaurantReportTools(h) : {},
  };
  // This profile read also returns project/task workload; HR alone is insufficient.
  if (!projects) delete perDomain.people.getTeamMember;
  // This owner-only adapter also rechecks report permissions at execution time.
  if (ctx.role !== 'ADMIN') delete perDomain.pharmacyReports.askPharmacyFinanceInsights;
  if (ctx.role !== 'ADMIN') delete perDomain.pharmacyReports.askPharmacyOwnerQuestion;
  // Read-only preparation needs an explicit relevant hint, even in the full
  // approval-continuation set. Broad Pharmacy/finance hints keep their existing tools.
  if (!PHARMACY_WORK_PACK_INTENT.test(hint)) delete perDomain.pharmacyReports.askPharmacyWorkPacks;
  // Owner-only, explicit-intent read of the cash-close anomaly check (#728).
  if (ctx.role !== 'ADMIN' || !PHARMACY_CASH_CLOSE_INTENT.test(hint))
    delete perDomain.pharmacyReports.askPharmacyCashCloseCheck;
  // WHA-1544 future hook: bind the accepted replenishment-report service here
  // under pharmacyReports only after its contract is accepted; no handler yet.

  // DEV-1053: the central support-session rule. A tool that reaches a member, role or
  // password change answers a support session with the refusal, records it, and runs
  // nothing: no approval card, no ledger row, whatever the client's history claims.
  if (ctx.supportSession === true) {
    for (const set of Object.values(perDomain)) {
      for (const name of Object.keys(set)) {
        if (!SUPPORT_REFUSED_ASSISTANT_TOOLS.has(name)) continue;
        set[name] = {
          ...set[name],
          needsApproval: false,
          execute: async () => {
            await recordSupportSessionRefusal({
              actor: {
                organizationId: ctx.organizationId,
                user: { id: ctx.userId, name: ctx.name, email: ctx.email, role: ctx.role },
                session: {
                  user: {
                    id: ctx.userId,
                    isSupportSession: true,
                    supportSessionId: ctx.supportOperator?.supportSessionId ?? undefined,
                    platformUserId: ctx.supportOperator?.platformUserId ?? undefined,
                  },
                },
              },
              source: 'SYSTEM',
              category: 'TEAM',
              action: `assistant.${name}`,
              metadata: { via: 'assistant' },
            });
            return { error: SUPPORT_SESSION_REFUSED_MESSAGE };
          },
        } as ToolSet[string];
      }
    }
  }

  const selectAll = hint.length === 0;
  const domains = selectAll ? null : selectDomains(hint);

  const tools: ToolSet = {};
  const adminTools = new Set<string>();
  for (const [domain, set] of Object.entries(perDomain) as [Domain, ToolSet][]) {
    const wholeDomain = selectAll || domains!.has(domain);
    for (const [name, t] of Object.entries(set)) {
      if (wholeDomain || CORE_TOOLS.has(name)) {
        tools[name] = withReplyLocale(t, opts.locale);
        // Match adminProcedure even if an ADMIN has a live permission denial.
        // These mixed reads include financial data for administrators.
        if (
          domain === 'finance' ||
          (domain === 'clients' && t.needsApproval) ||
          (h.isAdmin &&
            ['getClient', 'getOverview', 'getDashboardStats', 'getRecentActivity'].includes(name))
        )
          adminTools.add(name);
      }
    }
  }

  // Defense in depth: a thrown tool becomes a clean { error } the model can
  // recover from. Expected failures (auth refusals, not-found, ambiguity) are
  // already returned as { error } / { needsClarification } by the tools.
  for (const [name, t] of Object.entries(tools) as Array<
    [
      string,
      {
        execute?: (...args: unknown[]) => Promise<unknown>;
      },
    ]
  >) {
    const orig = t.execute;
    if (!orig) continue;
    t.execute = async (...args: unknown[]) => {
      try {
        if (adminTools.has(name) && !(await h.can('admin:access'))) {
          return { error: 'Administrator access is required.' };
        }
        if (tools[name].needsApproval && !writeScope.getStore()) {
          return await writeScope.run({}, () => orig(...args));
        }
        return await orig(...args);
      } catch {
        console.error('ASSISTANT_TOOL_EXECUTION_FAILED');
        return { error: 'This action is currently unavailable. Please try again.' };
      }
    };
  }

  // The ledger wraps outside the try/catch above, so a thrown write is recorded
  // as FAILED with the same clean { error } the model sees.
  if (!opts.ledger) return tools;
  opts.ledger.resolveTargets = async (name, input) => {
    if (!tools[name]?.needsApproval || (adminTools.has(name) && !(await h.can('admin:access')))) {
      return { targets: [], clarification: 'This action is unavailable.' };
    }
    return resolveApprovalTargets(h, name, input);
  };
  return withActionLedger(tools, opts.ledger);
}
