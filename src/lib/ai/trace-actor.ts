import { AsyncLocalStorage } from 'node:async_hooks';

/** Who and which conversation the AI calls made in this scope belong to, for PostHog. */
export type AIActor = {
  distinctId?: string;
  /** Groups the turns of one conversation (`$ai_session_id`). */
  sessionId?: string;
  /** Groups the model calls of one turn; a new one is minted when absent. */
  traceId?: string;
  /** The browser's PostHog session, to link a generation to its replay. */
  browserSessionId?: string;
};

export const aiActor = new AsyncLocalStorage<AIActor>();
