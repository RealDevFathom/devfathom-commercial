/**
 * A registration wave can send hundreds of requests for the same tenant. Only
 * share the host and license lookup while it is still waiting to be sent.
 * Nothing arriving after a read begins can see its result. Never put session
 * tokens, identities or registration writes in this queue.
 */
export function queueAcademicAccess<T>(lookup: (host: string) => Promise<T>) {
  const waiting = new Map<string, Promise<T>>();
  return (host: string): Promise<T> => {
    const queued = waiting.get(host);
    if (queued) return queued;
    if (waiting.size >= 256) return lookup(host);
    const pending = new Promise<void>((resolve) => setTimeout(resolve, 80)).then(() => {
      waiting.delete(host);
      return lookup(host);
    });
    waiting.set(host, pending);
    return pending;
  };
}
