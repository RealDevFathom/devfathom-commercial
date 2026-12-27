import { AsyncLocalStorage } from 'node:async_hooks';

export type ApprovalTarget = {
  kind: string;
  id: string;
  name: string;
  updatedAt?: Date;
};

export type ApprovalSnapshot = {
  targets: ApprovalTarget[];
  clarification?: string;
  error?: string;
};

// Each SDK step can execute several tools concurrently. Strict matching and
// approved identities must never leak to another invocation or a read.
export const writeScope = new AsyncLocalStorage<{ targets?: ApprovalTarget[] }>();

export function approvedTarget(id: string, name?: string) {
  const targets = writeScope.getStore()?.targets;
  return (
    !targets || targets.some((target) => target.id === id && (name == null || target.name === name))
  );
}

export function approvedVersion(id: string) {
  const updatedAt = writeScope.getStore()?.targets?.find((target) => target.id === id)?.updatedAt;
  return updatedAt ? { updatedAt } : {};
}
