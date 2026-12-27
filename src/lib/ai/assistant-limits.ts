// Keep browser preflight and HTTP validation on the same request limits.
export const ASSISTANT_LIMITS = {
  bodyBytes: 64 * 1024,
  messages: 40,
  messageChars: 8_000,
  totalChars: 32_000,
  userPerMinute: 20,
  orgPerMinute: 120,
} as const;

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

export type MessageLike = {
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
