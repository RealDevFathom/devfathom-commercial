// Synthetic transport for the pharmacy dashboard screen harness (PR 2551 visual QA).
// Reuses the counter harness session, theme and link mocks; only the router, entitlements and
// report data differ. Every branch name and amount here is made up.
import type { ReactNode } from 'react';

export {
  useSession,
  signIn,
  signOut,
  signOutEverything,
  SessionProvider,
  ThemeProvider,
  useTheme,
  redirect,
  default,
} from './counter-screens-mocks';

type Resolver = (input: unknown) => unknown;
declare global {
  interface Window {
    __dashboardScenario: { data: Record<string, unknown | Resolver>; modules: string[] };
  }
}

const router = {
  push: (url: string) => history.pushState(null, '', url),
  replace: (url: string) => history.replaceState(null, '', url),
  refresh: () => undefined,
  prefetch: () => undefined,
  back: () => undefined,
};
export const useRouter = () => router;
export const usePathname = () => '/dashboard';
export const useSearchParams = () => new URLSearchParams(location.search);

export const useEntitlements = () => ({
  organizationId: 'synthetic-org',
  vertical: 'PHARMACY',
  timeZone: 'Asia/Karachi',
  enabledModules: window.__dashboardScenario.modules,
});
export const EntitlementsProvider = ({ children }: { children: ReactNode }) => children;

const cache = new Map<string, unknown>();
const ready = (data: unknown) => ({
  data,
  status: 'success',
  fetchStatus: 'idle',
  isSuccess: true,
  isLoading: false,
  isPending: false,
  isFetching: false,
  isFetched: true,
  isError: false,
  error: null,
  dataUpdatedAt: Date.now(),
  refetch: async () => undefined,
});
const idle = { ...ready(undefined), isSuccess: false, isPending: true, status: 'pending' };

function procedure(path: string): unknown {
  return new Proxy(() => undefined, {
    get: (_target, prop: string) => {
      if (prop === 'useQuery')
        return (input: unknown, options?: { enabled?: boolean }) => {
          if (options?.enabled === false) return idle;
          const key = path + JSON.stringify(input ?? null);
          if (!cache.has(key)) {
            const source = window.__dashboardScenario.data[path.split('.').at(-1)!];
            cache.set(
              key,
              ready(typeof source === 'function' ? (source as Resolver)(input) : source)
            );
          }
          return cache.get(key);
        };
      if (prop === 'useMutation')
        return () => ({ isPending: false, error: null, mutateAsync: async () => null });
      if (prop === 'then') return undefined;
      return procedure(`${path}.${prop}`);
    },
  });
}
const utils: unknown = new Proxy(() => Promise.resolve(undefined), {
  get: (_target, prop) => (prop === 'then' ? undefined : utils),
  apply: () => Promise.resolve(undefined),
});
export const trpc = new Proxy(
  {},
  {
    get: (_target, prop: string) => {
      if (prop === 'useUtils' || prop === 'useContext') return () => utils;
      if (prop === 'Provider') return ({ children }: { children: ReactNode }) => children;
      return procedure(prop);
    },
  }
);
