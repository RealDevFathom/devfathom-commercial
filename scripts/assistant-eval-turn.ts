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
import { createAIModel, type CreateAIModelOptions, type AIModelSelection } from '@/lib/ai/provider';
import {
  ASK_FATHOM_MAX_MODEL_CALLS,
  ASK_FATHOM_MAX_TOOL_CALLS,
  ASK_FATHOM_TURN_TIMEOUT_MS,
  createTurnBudget,
} from '@/lib/ai/turn-budget';
import { limitToolCalls } from '@/lib/ai/tool-call-limit';
import { hasUnavailableApprovedTool } from '@/lib/ai/assistant-request';

export type EvalActor = AssistantContext & { locale: string; timeZone: string };
export type Answerer = { provider: string; modelId: string };
export async function runEvalTurn(input: {
  prompt: string;
  ctx: EvalActor;
  history?: UIMessage[];
  ledger?: ActionLedgerContext;
  executeFixture?: (name: string, args: unknown) => unknown;
  select?: (options: CreateAIModelOptions) => AIModelSelection;
}) {
  const { ctx, prompt, ledger, executeFixture } = input;
  const messages =
    input.history ??
    ([
      { id: 'eval-user', role: 'user', parts: [{ type: 'text', text: prompt }] },
    ] satisfies UIMessage[]);
  const continuation = messages.some((m) =>
    m.parts.some((p) => 'state' in p && p.state === 'approval-responded')
  );
  const base = buildAssistantTools(ctx, continuation ? {} : { hint: prompt });
  if (hasUnavailableApprovedTool(messages, new Set(Object.keys(base))))
    throw new Error('Unavailable approved tool');
  const executed: string[] = [];
  for (const [name, t] of Object.entries(base)) {
    const execute = t.execute;
    if (!execute) continue;
    base[name] = {
      ...t,
      execute: async (args, options) => {
        executed.push(name);
        const value = executeFixture
          ? await executeFixture(name, args)
          : await execute(args, options);
        return value;
      },
    };
  }
  const tools = limitToolCalls(
    ledger ? withActionLedger(base, ledger) : base,
    ASK_FATHOM_MAX_TOOL_CALLS
  );
  const names = Object.keys(tools);
  const toolChoice = continuation ? 'auto' : assistantToolChoice(prompt, tools);
  const reply = resolveReplyLocale(prompt, ctx.locale);
  const turn = createTurnBudget();
  const ai = (input.select ?? ((opts) => createAIModel(process.env, opts)))({
    feature: 'ask-fathom',
    organizationId: ctx.organizationId,
    turn,
    tier: assistantTurnTier({
      latestUserText: prompt,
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
    stopWhen: stepCountIs(ASK_FATHOM_MAX_MODEL_CALLS),
    abortSignal: AbortSignal.timeout(ASK_FATHOM_TURN_TIMEOUT_MS),
    experimental_transform: [
      ...(ledger ? [recordProposalsTransform<typeof tools>(ledger)] : []),
      createAnswerGuardTransform<typeof tools>(evidence),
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
  const text =
    responseMessage?.parts
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .at(-1) ?? '';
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
