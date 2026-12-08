import { AsyncLocalStorage } from 'node:async_hooks';

import type { BranchReach } from '@/lib/pharmacy/branch-admission';

/**
 * OW3: the request scope `branchReach` is memoised in. The tRPC base procedure opens one scope
 * per procedure call, so every check inside one call reads the person's reach once. Outside a
 * scope (REST routes, jobs, tests) nothing is memoised. A scope is never shared between
 * procedure calls, users, organisations or database handles: results are keyed by the handle,
 * the organisation, the person and the options.
 */
type Scope = WeakMap<object, Map<string, Promise<BranchReach>>>;

const storage = new AsyncLocalStorage<Scope>();

export function runInBranchReachScope<T>(run: () => T): T {
  return storage.run(new WeakMap(), run);
}

export function currentBranchReachScope(): Scope | undefined {
  return storage.getStore();
}
