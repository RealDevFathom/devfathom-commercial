/**
 * Bounds for the assistant HTTP route. The approval flag on a tool part is only
 * a confirmation in the client transcript; execute-time checks remain the
 * authorization boundary. This module decides which of those parts the server
 * is willing to run, and how large a request may be.
 */
import {
  InvalidToolApprovalError,
  InvalidToolApprovalSignatureError,
  ToolCallNotFoundForApprovalError,
  type UIMessage,
} from 'ai';

/** Most tokens one Ask Fathom model call may produce; a real answer is a few hundred. */
export const ASK_FATHOM_MAX_OUTPUT_TOKENS = 1_500;

export const UNAVAILABLE_MESSAGE =
  'Ask Fathom is currently unavailable. No cached answer was used.';
export const APPROVAL_REFUSED_MESSAGE =
  'That confirmation could not be verified, so nothing was changed. Ask again to get a new confirmation.';

/** The text a failed stream shows: approval refusals are named, everything else is "unavailable". */
export function assistantStreamError(error: unknown): string {
  return InvalidToolApprovalSignatureError.isInstance(error) ||
    InvalidToolApprovalError.isInstance(error) ||
    ToolCallNotFoundForApprovalError.isInstance(error) ||
    (error instanceof Error && /ToolApproval/.test(error.name))
    ? APPROVAL_REFUSED_MESSAGE
    : UNAVAILABLE_MESSAGE;
}

export function assistantRateKeys(userId: string, organizationId: string) {
  return [`assistant:user:${userId}`, `assistant:org:${organizationId}`] as const;
}

export const ASSISTANT_LIMITS = {
  bodyBytes: 64 * 1024,
  messages: 40,
  messageChars: 8_000,
  totalChars: 32_000,
  userPerMinute: 20,
  orgPerMinute: 120,
} as const;

export function contentLengthTooLarge(value: string | null): boolean {
  if (value == null || value.trim() === '') return false;
  if (!/^\d+$/.test(value.trim())) return true;
  return Number(value) > ASSISTANT_LIMITS.bodyBytes;
}

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

type MessageLike = {
  parts?: Array<{ type?: unknown; state?: unknown; toolName?: unknown; text?: unknown }>;
};

export function messagesTooLarge(messages: MessageLike[]): boolean {
  if (messages.length > ASSISTANT_LIMITS.messages) return true;
  let total = 0;
  for (const message of messages) {
    let chars = 0;
    for (const part of message.parts ?? []) {
      if (typeof part.text === 'string') chars += part.text.length;
    }
    if (chars > ASSISTANT_LIMITS.messageChars) return true;
    total += chars;
  }
  return total > ASSISTANT_LIMITS.totalChars;
}

function toolName(part: { type?: unknown; toolName?: unknown }): string | null {
  if (part.type === 'dynamic-tool') return typeof part.toolName === 'string' ? part.toolName : null;
  if (typeof part.type === 'string' && part.type.startsWith('tool-')) return part.type.slice(5);
  return null;
}

/** An approval the client already answered for a tool this server will not run. */
export function hasUnavailableApprovedTool(
  messages: MessageLike[],
  available: ReadonlySet<string>
): boolean {
  return messages.some((message) =>
    (message.parts ?? []).some((part) => {
      if (part.state !== 'approval-responded') return false;
      if (part.type === 'dynamic-tool' && typeof part.toolName !== 'string') return true;
      const name = toolName(part);
      return name !== null && !available.has(name);
    })
  );
}

const TOOL_PART_TYPE = /^(?:tool-|dynamic-tool$)/;

/**
 * Remove every tool part from client history except an approval the person has just
 * answered. Tool results in a request come from the client, never from this server, so
 * they must not reach the model or the grounding evidence; a continuation needs only the
 * `approval-responded` part, which is signature-checked and ledger-checked before it runs.
 * Assistant messages left with no parts are dropped.
 */
export function stripClientToolResults(messages: UIMessage[]): UIMessage[] {
  const out: UIMessage[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant') {
      out.push(message);
      continue;
    }
    const parts = message.parts.filter((part) => {
      const record = part as { type?: unknown; state?: unknown };
      if (typeof record.type !== 'string' || !TOOL_PART_TYPE.test(record.type)) return true;
      return record.state === 'approval-responded';
    });
    if (parts.length) out.push({ ...message, parts });
  }
  return out;
}
