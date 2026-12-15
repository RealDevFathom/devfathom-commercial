import { convertToModelMessages, stepCountIs, streamText, type UIMessage } from 'ai';
import { buildAssistantTools, assistantToolChoice, type AssistantContext } from '@/lib/ai/tools';
import {
  withActionLedger,
  recordProposalsTransform,
  type ActionLedgerContext,
} from '@/lib/ai/action-ledger';
import { createAnswerGuardTransform, GroundingEvidence } from '@/lib/ai/grounding';
import { assistantSystemPrompt, resolveReplyLocale } from '@/lib/ai/prompt';
import { assistantTurnTier } from '@/lib/ai/quick-lookup';
import type { CreateAIModelOptions, AIModelSelection } from '@/lib/ai/provider';
import {
  ASK_FATHOM_MAX_MODEL_CALLS,
  ASK_FATHOM_MAX_TOOL_CALLS,
  ASK_FATHOM_TURN_TIMEOUT_MS,
  createTurnBudget,
} from '@/lib/ai/turn-budget';
import { limitToolCalls } from '@/lib/ai/tool-call-limit';
import {
  ASK_FATHOM_MAX_OUTPUT_TOKENS,
  hasUnavailableApprovedTool,
} from '@/lib/ai/assistant-request';

export type EvalActor = AssistantContext & { locale: string; timeZone: string };
export type Answerer = { provider: string; modelId: string };
export async function runEvalTurn(input: {
  prompt: string;
  ctx: EvalActor;
  history?: UIMessage[];
  ledger?: ActionLedgerContext;
  executeFixture: (name: string, args: unknown) => unknown;
  select: (options: CreateAIModelOptions) => AIModelSelection;
}) {
  const { ctx, prompt, ledger, executeFixture } = input;
  const messages: UIMessage[] = input.history ?? [
    { id: 'eval-user', role: 'user', parts: [{ type: 'text', text: prompt }] },
  ];
  const continuation = messages.some((m) =>
    m.parts.some((p) => 'state' in p && p.state === 'approval-responded')
  );
  // Like the assistant route, route follow-ups using two user messages, but
  // resolve language and tier from the most recent non-empty user text only.
  const recent = messages
    .filter((message) => message.role === 'user')
    .map((message) =>
      message.parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join(' ')
    )
    .filter((text) => text.trim())
    .slice(-2);
  const latestUserText = recent.at(-1) ?? '';
  const hint = recent.join(' \n ');
  const reply = resolveReplyLocale(latestUserText, ctx.locale);
  const base = buildAssistantTools(ctx, {
    locale: reply.locale,
    ...(continuation ? {} : { hint }),
  });
  if (hasUnavailableApprovedTool(messages, new Set(Object.keys(base))))
    throw new Error('Unavailable approved tool');
  const executed: string[] = [];
  for (const [name, t] of Object.entries(base)) {
    if (!t.execute) continue;
    base[name] = {
      ...t,
      execute: async (args) => {
        executed.push(name);
        return executeFixture(name, args);
      },
    };
  }
  const tools = limitToolCalls(
    ledger ? withActionLedger(base, ledger) : base,
    ASK_FATHOM_MAX_TOOL_CALLS
  );
  const names = Object.keys(tools);
  const toolChoice = continuation ? 'auto' : assistantToolChoice(hint, tools);
  const turn = createTurnBudget();
  const ai = input.select({
    feature: 'ask-fathom',
    organizationId: ctx.organizationId,
    turn,
    tier: assistantTurnTier({
      latestUserText,
      isApprovalContinuation: continuation,
      forcedTool: toolChoice !== 'auto',
      toolNames: names,
    }),
  });
  const evidence = new GroundingEvidence();
  evidence.addConversation(messages);
  const result = streamText({
    model: ai.model,
    providerOptions: ai.providerOptions,
    system: assistantSystemPrompt(ctx, names, reply.locale, reply.workspaceDefault),
    messages: await convertToModelMessages(messages),
    tools,
    toolChoice,
    maxRetries: 0,
    maxOutputTokens: ASK_FATHOM_MAX_OUTPUT_TOKENS,
    stopWhen: stepCountIs(ASK_FATHOM_MAX_MODEL_CALLS),
    abortSignal: AbortSignal.timeout(ASK_FATHOM_TURN_TIMEOUT_MS),
    experimental_transform: [
      ...(ledger ? [recordProposalsTransform<typeof tools>(ledger)] : []),
      createAnswerGuardTransform<typeof tools>(evidence, undefined, reply.locale),
    ],
    experimental_toolApprovalSecret: ledger?.approvalSecret,
  });
  let responseMessage: UIMessage | undefined;
  let crash = '';
  await result
    .toUIMessageStream({
      originalMessages: messages,
      onFinish: ({ responseMessage: m }) => {
        responseMessage = m;
      },
      onError: () => {
        crash = 'Provider or stream failure';
        return crash;
      },
    })
    .pipeTo(new WritableStream());
  const steps = await result.steps;
  const routes = steps.map((step) => {
    const route = step.providerMetadata?.devfathomRouting;
    if (typeof route?.provider === 'string' && typeof route.modelId === 'string')
      return { provider: route.provider, modelId: route.modelId };
    return ai.provider === 'auto'
      ? null
      : { provider: step.model.provider, modelId: step.response.modelId };
  });
  const answerer = crash ? null : (routes.at(-1) ?? null);
  const text = steps
    .map((s) => s.text)
    .filter(Boolean)
    .join('\n');
  return {
    executed,
    proposed: steps.flatMap((s) => s.toolCalls.map((t) => t.toolName)),
    hadError: steps.some((s) =>
      s.content.some(
        (c) =>
          c.type === 'tool-error' ||
          (c.type === 'tool-result' &&
            c.output !== null &&
            typeof c.output === 'object' &&
            'error' in c.output)
      )
    ),
    text,
    crash,
    answerer,
    routes,
    usage: await result.totalUsage,
    responseMessage,
  };
}
