import {
  streamText,
  validateUIMessages,
  convertToModelMessages,
  stepCountIs,
  type UIMessage,
} from 'ai';
import {
  ASSISTANT_LIMITS,
  assistantRateKeys,
  ASK_FATHOM_MAX_OUTPUT_TOKENS,
  assistantStreamError,
  contentLengthTooLarge,
  hasUnavailableApprovedTool,
  messagesTooLarge,
  stripClientToolResults,
  UNAVAILABLE_MESSAGE,
  utf8Bytes,
} from '@/lib/ai/assistant-request';
import { assistantVertical } from '@/lib/ai/context';
import { rateLimit } from '@/lib/rate-limit';
import { logAIProviderUnavailable, readAskFathomAvailability } from '@/lib/ai/ask-fathom-settings';
import { createAIModel } from '@/lib/ai/provider';
import { assistantToolChoice, buildAssistantTools } from '@/lib/ai/tools';
import { assistantSystemPrompt, resolveReplyLocale } from '@/lib/ai/prompt';
import { createAnswerGuardTransform, GroundingEvidence } from '@/lib/ai/grounding';
import { assistantTurnTier } from '@/lib/ai/quick-lookup';
import { limitToolCalls } from '@/lib/ai/tool-call-limit';
import {
  ASK_FATHOM_MAX_MODEL_CALLS,
  ASK_FATHOM_MAX_TOOL_CALLS,
  ASK_FATHOM_TURN_TIMEOUT_MS,
  createTurnBudget,
} from '@/lib/ai/turn-budget';
import { responseForPasswordChange } from '@/lib/auth/session-state';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { supportOperatorIdentity } from '@/lib/tenancy/support-session-rule';
import { createTenantDb } from '@/lib/tenancy/scoped-db';
import { resolveOrganizationEntitlements } from '@/lib/entitlements';
import { createAssistantUsageRecorder } from '@/lib/ai/assistant-usage';
import { createActionLedgerContext, recordProposalsTransform } from '@/lib/ai/action-ledger';
import { aiActor } from '@/lib/ai/trace-actor';
import { aiId, createAITrace, traceToolSpans } from '@/lib/ai/tracing';

// The turn itself stops at 90 s (ASK_FATHOM_TURN_TIMEOUT_MS); this leaves room to
// finish the stream and log after the deadline.
export const maxDuration = 120;

// The text of the last couple of user messages — used to route which tool
// domains to load (including the prior turn handles follow-ups like "do it").
function recentUserText(messages: UIMessage[], count = 2): string {
  const texts: string[] = [];
  for (let i = messages.length - 1; i >= 0 && texts.length < count; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const t = (m.parts ?? [])
      .filter(
        (p): p is { type: 'text'; text: string } =>
          p.type === 'text' && typeof (p as { text?: unknown }).text === 'string'
      )
      .map((p) => p.text)
      .join(' ');
    if (t.trim()) texts.push(t);
  }
  return texts.reverse().join(' \n ');
}
import {
  ASK_FATHOM_DEMO_ERROR,
  ASK_FATHOM_DISABLED_ERROR,
  ASK_FATHOM_NOT_CONFIGURED_ERROR,
  ASK_FATHOM_RATE_LIMITED_ERROR,
} from '@/lib/ai/ask-fathom-refusals';

const UNAVAILABLE = UNAVAILABLE_MESSAGE;
const NOT_CONFIGURED = ASK_FATHOM_NOT_CONFIGURED_ERROR;

export async function POST(req: Request) {
  try {
    return await respond(req);
  } catch (error) {
    const passwordChange = responseForPasswordChange(error);
    if (passwordChange) return passwordChange;
    console.error('ASSISTANT_REQUEST_FAILED');
    return Response.json({ error: UNAVAILABLE }, { status: 503 });
  }
}

async function respond(req: Request) {
  const actor = await resolveTenantActor({ request: req });
  if (!actor?.session.user?.id) {
    return new Response('Unauthorized', { status: 401 });
  }
  const session = actor.session;
  const organization = actor.organization;
  const [userKey, orgKey] = assistantRateKeys(session.user.id, organization.id);
  const [userGate, orgGate] = await Promise.all([
    rateLimit(userKey, ASSISTANT_LIMITS.userPerMinute, 60_000),
    rateLimit(orgKey, ASSISTANT_LIMITS.orgPerMinute, 60_000),
  ]);
  if (!userGate.ok || !orgGate.ok) {
    const retryAfter = Math.max(userGate.retryAfter, orgGate.retryAfter, 1);
    return Response.json(
      { error: ASK_FATHOM_RATE_LIMITED_ERROR },
      { status: 429, headers: { 'Retry-After': String(retryAfter) } }
    );
  }
  if (contentLengthTooLarge(req.headers.get('content-length'))) {
    return Response.json({ error: 'Assistant request is too large.' }, { status: 413 });
  }
  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch {
    return Response.json({ error: 'Invalid assistant messages.' }, { status: 400 });
  }
  if (utf8Bytes(rawBody) > ASSISTANT_LIMITS.bodyBytes) {
    return Response.json({ error: 'Assistant request is too large.' }, { status: 413 });
  }
  const tenantDb = createTenantDb(organization.id);
  // Every POST (including approval continuations) rechecks current company chat policy.
  // Requests already past this gate are not cancelled when an administrator disables chat.
  // The launcher's askFathomSettings query uses this same check, so the two cannot disagree.
  const check = await readAskFathomAvailability(tenantDb, organization.id);
  if (!check) {
    return Response.json({ error: UNAVAILABLE }, { status: 503 });
  }
  if (!check.availability.askFathomEnabled) {
    return Response.json({ error: ASK_FATHOM_DISABLED_ERROR }, { status: 403 });
  }

  let messages: UIMessage[];
  // useChat's chat id: one conversation.
  let conversationId: string | undefined;
  try {
    const body = JSON.parse(rawBody) as { id?: unknown; messages?: unknown };
    conversationId = aiId(body?.id);
    messages = await validateUIMessages({ messages: body?.messages });
    if (
      !messages.length ||
      messages.some(
        (message) =>
          message.role === 'system' ||
          (message.role === 'user' && message.parts.some((part) => part.type !== 'text')) ||
          message.parts.some((part) => part.type === 'file')
      )
    )
      throw new Error('Invalid messages');
  } catch {
    return Response.json({ error: 'Invalid assistant messages.' }, { status: 400 });
  }
  // Tool results in the request come from the client, not this server: drop them.
  messages = stripClientToolResults(messages);
  if (!messages.length) {
    return Response.json({ error: 'Invalid assistant messages.' }, { status: 400 });
  }
  if (messagesTooLarge(messages)) {
    return Response.json({ error: 'Assistant request is too large.' }, { status: 413 });
  }
  // Demo is a reason in the shared availability check; the launcher hides on the same value.
  // The session's own organization flag stays as a second guard: the refusal never loosens.
  if (check.availability.unavailableReason === 'DEMO_WORKSPACE' || organization.isDemo) {
    return Response.json({ error: ASK_FATHOM_DEMO_ERROR }, { status: 403 });
  }
  // Rechecked for every request, including approved tool continuations. An unset,
  // disabled or incomplete provider (AI_PROVIDER, AI_MODEL, provider credentials) ends here.
  if (!check.provider.ready) {
    logAIProviderUnavailable('ASSISTANT_PROVIDER_UNAVAILABLE', check.provider);
    return Response.json({ error: NOT_CONFIGURED }, { status: 503 });
  }
  // The routed chain can also be off (SuperAdmin switch) or have every candidate
  // at its monthly spend cap: answer with the same unavailable state before streaming.
  if (check.routed && !check.routed.available) {
    console.error('ASSISTANT_PROVIDER_UNAVAILABLE', {
      reason: check.routed.reason,
      provider: 'auto',
    });
    return Response.json({ error: UNAVAILABLE }, { status: 503 });
  }
  const entitlements = await resolveOrganizationEntitlements(organization.id, tenantDb);

  const ctx = {
    organizationId: organization.id,
    vertical: assistantVertical(entitlements.vertical),
    userId: session.user.id,
    role: session.user.role ?? 'EMPLOYEE',
    name: session.user.name,
    email: session.user.email,
    department: session.user.department,
    status: session.user.status,
    enabledModules: entitlements.enabledModules,
    supportSession: Boolean(actor.support || session.user.isSupportSession),
    supportOperator: supportOperatorIdentity({ support: actor.support, session }) ?? undefined,
  };
  // DEV-576 write ledger: approval-gated writes run once, only as proposed.
  const ledger = createActionLedgerContext({ organizationId: organization.id, userId: ctx.userId });

  // SECURITY INVARIANT (AI-04): the approval gate is a UX confirmation, NOT the
  // security boundary. The client supplies the full message history including the
  // approval parts, so a forged `approved: true` with a matching approvalId could
  // skip the user's own confirmation. That is acceptable ONLY because every write
  // tool re-checks authorization inside its own `execute` (e.g. `if (!h.isAdmin)
  // return { error }`). NEVER relax an in-`execute` authz check on the assumption
  // that the approval flow already protected it — it does not.
  //
  // An approval-continuation carries a just-approved tool part. The approved
  // tool MUST be in the toolset for the SDK to execute it — so on these requests
  // we load the full currently entitled set (one call) rather than risk hint-routing dropping it.
  const isApprovalContinuation = messages.some((m) =>
    (m.parts ?? []).some(
      (p) =>
        typeof (p as { state?: unknown }).state === 'string' &&
        (p as { state: string }).state === 'approval-responded'
    )
  );

  // The workspace's stored locale is the default reply language; Urdu script in the
  // latest message, or an explicit choice of language, still wins.
  const stored = await tenantDb.organization.findUnique({
    where: { id: organization.id },
    select: { locale: true, timezone: true },
  });
  const reply = resolveReplyLocale(recentUserText(messages, 1), stored?.locale);
  const hint = recentUserText(messages);
  const assembled = buildAssistantTools(ctx, {
    locale: reply.locale,
    req,
    ...(isApprovalContinuation ? {} : { hint }),
    ledger,
  });
  // Client approval history cannot resurrect a disabled or wrong-vertical tool.
  if (hasUnavailableApprovedTool(messages, new Set(Object.keys(assembled)))) {
    return Response.json({ error: 'This action is no longer available.' }, { status: 403 });
  }
  let modelMessages;
  try {
    modelMessages = await convertToModelMessages(messages);
  } catch {
    return Response.json({ error: 'Invalid assistant messages.' }, { status: 400 });
  }
  // One turn: at most 90 s, 4 model calls (every provider attempt, retries and
  // failovers included) and 6 tool calls.
  const turn = createTurnBudget();
  const tools = limitToolCalls(assembled, ASK_FATHOM_MAX_TOOL_CALLS);
  const toolChoice = assistantToolChoice();
  const tier = assistantTurnTier({
    latestUserText: recentUserText(messages, 1),
    isApprovalContinuation,
    forcedTool: toolChoice !== 'auto',
    toolNames: Object.keys(tools),
  });
  // Every figure in the answer must come from this turn's tool results, the tools'
  // earlier results in the conversation or the user's own text.
  const evidence = new GroundingEvidence();
  evidence.addConversation(messages);
  // One turn is one user message, so an approval continuation joins the same trace.
  // A support session is the platform operator, not the impersonated member.
  const trace = aiActor.run(
    {
      distinctId: ctx.supportSession
        ? (ctx.supportOperator?.platformUserId ?? undefined)
        : ctx.userId,
      sessionId: conversationId,
      traceId: aiId(messages.findLast((message) => message.role === 'user')?.id),
      browserSessionId: req.headers.get('x-posthog-session-id') ?? undefined,
    },
    createAITrace
  );
  let ai: ReturnType<typeof createAIModel>;
  try {
    ai = aiActor.run(trace, () =>
      createAIModel(process.env, {
        feature: 'ask-fathom',
        organizationId: organization.id,
        tier,
        turn,
      })
    );
  } catch {
    console.error('ASSISTANT_PROVIDER_UNAVAILABLE', {
      reason: 'MODEL_CREATE_FAILED',
      provider: check.provider.provider,
    });
    return Response.json({ error: UNAVAILABLE }, { status: 503 });
  }
  const recordStep = createAssistantUsageRecorder({
    organizationId: organization.id,
    userId: ctx.userId,
    db: tenantDb,
    feature: 'ask-fathom',
    fallback: { provider: ai.provider, model: ai.modelId },
  });
  const result = streamText({
    model: ai.model,
    system: assistantSystemPrompt(
      { ...ctx, timeZone: stored?.timezone },
      Object.keys(tools),
      reply.locale,
      reply.workspaceDefault
    ),
    messages: modelMessages,
    // Cost control: send only the tools relevant to what the user is asking
    // about (a core read set + the matched domain), not all ~96 every request.
    // The hint is the recent user text. See buildAssistantTools / tools.ts.
    tools: traceToolSpans(tools, trace),
    toolChoice,
    // Each step is one model call; the routed model also spends the shared turn
    // budget on every attempt, so a retry or failover cannot exceed it either.
    stopWhen: stepCountIs(ASK_FATHOM_MAX_MODEL_CALLS),
    // The router owns retries (one jittered retry, then failover); the SDK's own
    // retries would multiply attempts past the turn budget.
    maxRetries: 0,
    // Hard cap on one model call's output, so a runaway answer ends as a normal
    // finish (and is metered) instead of streaming until the turn timeout.
    maxOutputTokens: ASK_FATHOM_MAX_OUTPUT_TOKENS,
    onStepFinish: recordStep,
    abortSignal: AbortSignal.any([req.signal, AbortSignal.timeout(ASK_FATHOM_TURN_TIMEOUT_MS)]),
    // 1. Record each approval request in the write ledger before its card leaves.
    // 2. Dosing, number grounding and language checks on every text block.
    experimental_transform: [
      recordProposalsTransform(ledger),
      createAnswerGuardTransform<typeof tools>(evidence, undefined, reply.locale),
    ],
    providerOptions: ai.providerOptions,
    // Approvals are HMAC-signed and verified before any approved tool runs.
    experimental_toolApprovalSecret: ledger.approvalSecret,
  });

  return result.toUIMessageStreamResponse({
    onError: (error) => {
      console.error('ASSISTANT_STREAM_FAILED');
      return assistantStreamError(error);
    },
  });
}
