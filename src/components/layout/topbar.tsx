'use client';

import { useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { signOutEverything } from '@/lib/auth/sign-out';
import {
  Search,
  Bell,
  Moon,
  Sun,
  LogOut,
  User,
  CheckCheck,
  Menu,
  FolderKanban,
  CheckSquare,
  Briefcase,
  StickyNote,
  Users as UsersIcon,
  Loader2,
  Sparkles,
  Plus,
  Repeat2,
} from 'lucide-react';
import { useTheme } from '@/components/theme-provider';
import { useEntitlements } from '@/components/entitlements-provider';
import { isModuleGranted, moduleForProcedure } from '@/lib/module-catalog';
import { notificationHref } from '@/lib/notification-link';
import { getSearchCategoryAccess } from '@/lib/search-access';
import { cn } from '@/lib/utils';
import {
  inviteCopyForVertical,
  workspaceSubtitleForVertical,
  type OrganizationVertical,
} from '@/lib/vertical-catalog';
import { isAssistantAvailable, useAssistant } from '@/lib/assistant-store';
import { trpc } from '@/lib/trpc';
import { formatDistanceToNow } from 'date-fns';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { FathomMark } from '@/components/brand/logo';
import type { TenantBrand } from '@/lib/tenant-brand';
import { TopbarBreadcrumbs } from './topbar-breadcrumbs';
import { useBrowserOnline } from '@/components/pharmacy/counter/use-browser-online';
import { useVisibleNavigation } from './sidebar';
// Badge unused after notification refactor
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
// Lazy-load the cmdk-backed command palette so cmdk only loads on first ⌘K.
// All Command* primitives live in the same module (which pulls in cmdk), so
// every one must be dynamic to keep cmdk out of the topbar chunk.
const CommandDialog = dynamic(
  () => import('@/components/ui/command').then((m) => m.CommandDialog),
  { ssr: false }
);
const CommandEmpty = dynamic(() => import('@/components/ui/command').then((m) => m.CommandEmpty));
const CommandGroup = dynamic(() => import('@/components/ui/command').then((m) => m.CommandGroup));
const CommandInput = dynamic(() => import('@/components/ui/command').then((m) => m.CommandInput));
const CommandItem = dynamic(() => import('@/components/ui/command').then((m) => m.CommandItem));
const CommandList = dynamic(() => import('@/components/ui/command').then((m) => m.CommandList));

// Warm the shared cmdk chunk before the first click. The palette stays lazily
// rendered, but opening it no longer has to wait on a cold network request.
const preloadCommandPalette = () => import('@/components/ui/command');

const subscribeToHydration = () => () => {};

function NavigationCommands({ onSelect }: { onSelect: (href: string) => void }) {
  // Use the same grants, vertical, roles and server-resolved capabilities as
  // the workspace navigation, rather than the breadcrumb label dictionary.
  const { filteredNav } = useVisibleNavigation();

  return (
    <CommandGroup heading="Navigation">
      {filteredNav.map(({ href, label }) => (
        <CommandItem key={href} onSelect={() => onSelect(href)}>
          {label}
        </CommandItem>
      ))}
    </CommandGroup>
  );
}

/** The role line under the signed-in member's name, shared by every workspace bar. */
export function useWorkspaceRoleLabel(): string {
  const { data: session } = useSession();
  const { vertical } = useEntitlements();
  const role = session?.user?.role;
  return role === 'ADMIN' || role === 'HR' || role === 'EMPLOYEE'
    ? `Workspace role: ${inviteCopyForVertical(vertical).baseRoleLabels[role]}`
    : 'Workspace member';
}

const getInitials = (name: string) =>
  name
    .split(' ')
    .map((n) => n[0])
    .join('')
    .toUpperCase()
    .slice(0, 2);

/** The workspace mark and name, linking to the dashboard. */
export function WorkspaceBrandLink({
  brand,
  subtitle,
  vertical: requestedVertical,
  textClassName = 'hidden leading-tight sm:block',
  className,
}: {
  brand?: TenantBrand;
  subtitle?: string;
  vertical?: OrganizationVertical;
  textClassName?: string;
  /** Extra classes for the link, e.g. the counter's 44px touch target (DEV-1005). */
  className?: string;
}) {
  const { vertical } = useEntitlements();
  const workspaceLabel = subtitle ?? workspaceSubtitleForVertical(requestedVertical ?? vertical);
  return (
    <Link
      href="/dashboard"
      className={cn(
        'flex shrink-0 items-center gap-3 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        className
      )}
    >
      <span className="sr-only">Open dashboard</span>
      {brand?.markUrl || brand?.logoUrl ? (
        <Image
          src={brand.markUrl ?? brand.logoUrl ?? ''}
          alt=""
          width={40}
          height={40}
          unoptimized
          className="h-10 w-10 rounded-xl object-contain"
        />
      ) : (
        <FathomMark className="h-10 w-10" variant="brand" />
      )}
      <div className={textClassName}>
        <span className="block text-sm font-semibold tracking-[-0.03em] text-foreground">
          {brand?.displayName ?? 'DevFathom'}
        </span>
        <span className="block text-xs text-muted-foreground">{workspaceLabel}</span>
      </div>
    </Link>
  );
}

/**
 * Global search: the search button, the ⌘K shortcut and the lazily loaded palette.
 * `compact` keeps the button icon-sized at every width (a bar with less room).
 */
export function WorkspaceSearch({ compact = false }: { compact?: boolean } = {}) {
  const [commandOpen, setCommandOpen] = useState(false);
  // Mount the lazily-rendered palette once it has first been opened, then keep
  // it mounted so subsequent opens are immediate.
  const [commandLoaded, setCommandLoaded] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const router = useRouter();
  const { vertical, enabledModules } = useEntitlements();

  // Warm the palette once the browser has finished the initial render. Pointer
  // and keyboard intent below also starts this preload for very early opens.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void preloadCommandPalette();
    }, 250);
    return () => window.clearTimeout(timer);
  }, []);

  // Keep requests controlled without making the interface feel sluggish.
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedSearch(searchInput.trim()), 100);
    return () => clearTimeout(t);
  }, [searchInput]);

  const handleCommandOpenChange = useCallback((open: boolean) => {
    if (open) {
      void preloadCommandPalette();
      setCommandLoaded(true);
      setCommandOpen(true);
    } else {
      setCommandOpen(false);
      setSearchInput('');
      setDebouncedSearch('');
    }
  }, []);

  const searchAccess = getSearchCategoryAccess({ vertical, enabledModules });
  const canSearchRecords = Object.values(searchAccess).some(Boolean);
  const searchQuery = trpc.search.global.useQuery(
    { query: debouncedSearch },
    { enabled: commandOpen && debouncedSearch.length > 0 && canSearchRecords, staleTime: 30_000 }
  );

  const goTo = (href: string) => {
    handleCommandOpenChange(false);
    router.push(href);
  };

  // Cmd+K keyboard shortcut
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.key === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        handleCommandOpenChange(!commandOpen);
      }
    };
    document.addEventListener('keydown', down);
    return () => document.removeEventListener('keydown', down);
  }, [commandOpen, handleCommandOpenChange]);

  return (
    <>
      <button
        onClick={() => handleCommandOpenChange(true)}
        onPointerEnter={() => void preloadCommandPalette()}
        onFocus={() => void preloadCommandPalette()}
        className={cn('studio-search', compact && 'lg:w-11! lg:justify-center! lg:px-0!')}
      >
        <Search className="h-4 w-4 shrink-0" />
        <span className="sr-only">
          {vertical === 'PHARMACY' ? 'Search the pharmacy' : 'Search company hub'}
        </span>
        <span
          aria-hidden="true"
          className={cn(
            'hidden min-w-0 flex-1 truncate whitespace-nowrap text-left',
            !compact && 'lg:block'
          )}
        >
          Search workspace
        </span>
        <kbd
          aria-hidden="true"
          className={cn(
            'pointer-events-none hidden shrink-0 select-none font-mono text-[10px] text-text-body xl:inline-flex',
            compact && 'xl:hidden'
          )}
        >
          ⌘K
        </kbd>
      </button>

      {/* Command palette (Cmd+K) */}
      {commandLoaded && (
        <CommandDialog
          open={commandOpen}
          onOpenChange={handleCommandOpenChange}
          commandProps={{ shouldFilter: false }}
        >
          <CommandInput
            aria-label="Search records"
            placeholder="Search workspace…"
            value={searchInput}
            onValueChange={setSearchInput}
          />
          <CommandList>
            {debouncedSearch.length === 0 ? (
              <NavigationCommands onSelect={goTo} />
            ) : canSearchRecords && searchQuery.isLoading ? (
              <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">
                <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> Searching…
              </div>
            ) : (
              (() => {
                // Cached data can outlive a licence or vertical change.
                const r = searchQuery.data
                  ? {
                      projects: searchAccess.projects
                        ? searchQuery.data.projects.map((project) => ({
                            ...project,
                            client: searchAccess.clients ? project.client : null,
                          }))
                        : [],
                      tasks: searchAccess.tasks ? searchQuery.data.tasks : [],
                      clients: searchAccess.clients ? searchQuery.data.clients : [],
                      notes: searchAccess.notes ? searchQuery.data.notes : [],
                      team: searchAccess.team ? searchQuery.data.team : [],
                    }
                  : undefined;
                const empty =
                  !r ||
                  (r.projects.length === 0 &&
                    r.tasks.length === 0 &&
                    r.clients.length === 0 &&
                    r.notes.length === 0 &&
                    r.team.length === 0);
                if (empty)
                  return (
                    <CommandEmpty>No results for &ldquo;{debouncedSearch}&rdquo;.</CommandEmpty>
                  );
                return (
                  <>
                    {r!.projects.length > 0 && (
                      <CommandGroup heading="Projects">
                        {r!.projects.map((p) => (
                          <CommandItem
                            key={`p-${p.id}`}
                            value={`project ${p.name} ${p.client?.name ?? ''}`}
                            onSelect={() => goTo(`/projects/${p.id}`)}
                          >
                            <FolderKanban className="mr-2 h-3.5 w-3.5 text-muted-foreground" />
                            <span className="flex-1 truncate">{p.name}</span>
                            <span className="ml-2 shrink-0 text-[10px] text-muted-foreground">
                              {p.client?.name ?? (p.type === 'INTERNAL' ? 'Internal' : '')}
                            </span>
                          </CommandItem>
                        ))}
                      </CommandGroup>
                    )}
                    {r!.tasks.length > 0 && (
                      <CommandGroup heading="Tasks">
                        {r!.tasks.map((t) => {
                          const projectId = t.column?.board?.project?.id;
                          const projectName = t.column?.board?.project?.name ?? '';
                          return (
                            <CommandItem
                              key={`t-${t.id}`}
                              value={`task ${t.title} ${projectName}`}
                              onSelect={() => projectId && goTo(`/projects/${projectId}`)}
                            >
                              <CheckSquare className="mr-2 h-3.5 w-3.5 text-muted-foreground" />
                              <span className="flex-1 truncate">{t.title}</span>
                              <span className="ml-2 shrink-0 text-[10px] text-muted-foreground">
                                {projectName}
                              </span>
                            </CommandItem>
                          );
                        })}
                      </CommandGroup>
                    )}
                    {r!.clients.length > 0 && (
                      <CommandGroup heading="Clients">
                        {r!.clients.map((c) => (
                          <CommandItem
                            key={`c-${c.id}`}
                            value={`client ${c.name} ${c.industry ?? ''}`}
                            onSelect={() => goTo(`/clients/${c.id}`)}
                          >
                            <Briefcase className="mr-2 h-3.5 w-3.5 text-muted-foreground" />
                            <span className="flex-1 truncate">{c.name}</span>
                            {c.industry && (
                              <span className="ml-2 shrink-0 text-[10px] text-muted-foreground">
                                {c.industry}
                              </span>
                            )}
                          </CommandItem>
                        ))}
                      </CommandGroup>
                    )}
                    {r!.notes.length > 0 && (
                      <CommandGroup heading="Notes">
                        {r!.notes.map((n) => (
                          <CommandItem
                            key={`n-${n.id}`}
                            value={`note ${n.title}`}
                            onSelect={() => goTo(`/notes/${n.id}`)}
                          >
                            <StickyNote className="mr-2 h-3.5 w-3.5 text-muted-foreground" />
                            <span className="flex-1 truncate">{n.title || 'Untitled'}</span>
                            <span className="ml-2 shrink-0 text-[10px] text-muted-foreground capitalize">
                              {n.visibility.toLowerCase()}
                            </span>
                          </CommandItem>
                        ))}
                      </CommandGroup>
                    )}
                    {r!.team.length > 0 && (
                      <CommandGroup heading="Team">
                        {r!.team.map((u) => (
                          <CommandItem
                            key={`u-${u.id}`}
                            value={`user ${u.name} ${u.title ?? ''}`}
                            onSelect={() => goTo(`/team/${u.id}`)}
                          >
                            <UsersIcon className="mr-2 h-3.5 w-3.5 text-muted-foreground" />
                            <span className="flex-1 truncate">{u.name}</span>
                            {u.title && (
                              <span className="ml-2 shrink-0 text-[10px] text-muted-foreground">
                                {u.title}
                              </span>
                            )}
                          </CommandItem>
                        ))}
                      </CommandGroup>
                    )}
                  </>
                );
              })()
            )}
          </CommandList>
        </CommandDialog>
      )}
    </>
  );
}

/** Opens the Ask Fathom assistant when this workspace has it. */
export function AskFathomButton() {
  const { data: session } = useSession();
  const openAssistant = useAssistant((s) => s.setOpen);
  const assistantAvailable = useAssistant((state) =>
    isAssistantAvailable(state, session?.user.organizationId)
  );
  if (!assistantAvailable) return null;
  return (
    <button
      type="button"
      onClick={() => openAssistant(true)}
      title="Open Ask Fathom chat"
      className="studio-assistant-button disabled:cursor-not-allowed disabled:opacity-50 disabled:transform-none motion-reduce:transform-none motion-reduce:transition-none"
      aria-label="Open Ask Fathom assistant"
    >
      <Sparkles className="h-[18px] w-[18px] text-accent-brand" />
      <span className="hidden text-xs font-semibold lg:inline">Ask Fathom</span>
    </button>
  );
}

/** Switches between the light and dark theme once the page has hydrated. */
export function ThemeToggleButton() {
  const { theme, setTheme } = useTheme();
  const mounted = useSyncExternalStore(
    subscribeToHydration,
    () => true,
    () => false
  );
  if (!mounted) return null;
  return (
    <button
      onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
      className="studio-icon-button hidden sm:flex"
      aria-label={theme === 'dark' ? 'Use light theme' : 'Use dark theme'}
    >
      {theme === 'dark' ? (
        <Sun className="h-[18px] w-[18px]" />
      ) : (
        <Moon className="h-[18px] w-[18px]" />
      )}
    </button>
  );
}

/** The signed-in member's menu: profile, switch organization and sign out. */
export function AccountMenu() {
  const router = useRouter();
  const { data: session } = useSession();
  const roleLabel = useWorkspaceRoleLabel();
  // DEV-957 phase 2 (shared till): a page opened with no connection (the stored offline
  // counter page) cannot check who is signed in, so it never presents the last person as
  // the one using the computer now.
  const browserOnline = useBrowserOnline();
  const signOutStarted = useRef(false);
  const [signingOut, setSigningOut] = useState(false);
  if (!session?.user) return null;

  async function signOutOnce(...args: Parameters<typeof signOutEverything>) {
    // Both menu actions end the session. Lock immediately, including before React repaints.
    if (signOutStarted.current) return;
    signOutStarted.current = true;
    setSigningOut(true);
    try {
      await signOutEverything(...args);
    } catch {
      signOutStarted.current = false;
      setSigningOut(false);
      toast.error('Could not sign out. Try again.');
    }
  }

  return (
    <DropdownMenu>
      <span
        aria-live="polite"
        aria-atomic="true"
        role={signingOut ? 'status' : undefined}
        className="sr-only"
      >
        {signingOut ? 'Signing out…' : null}
      </span>
      <DropdownMenuTrigger className="studio-avatar-button" disabled={signingOut}>
        <span className="sr-only">
          {browserOnline ? `Open account menu for ${session.user.name}` : 'Open account menu'}
        </span>
        {signingOut ? (
          <Loader2 aria-hidden="true" className="size-5 motion-safe:animate-spin" />
        ) : (
          <Avatar aria-hidden="true" className="h-8 w-8">
            {browserOnline ? (
              <AvatarImage src={session.user.image ?? undefined} alt={session.user.name} />
            ) : null}
            <AvatarFallback className="bg-muted text-foreground text-xs font-medium">
              {browserOnline ? getInitials(session.user.name) : '–'}
            </AvatarFallback>
          </Avatar>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <div className="px-2 py-2">
          {browserOnline ? (
            <>
              <p className="text-sm font-medium">{session.user.name}</p>
              <p className="text-xs text-muted-foreground">{session.user.email}</p>
              <p className="mt-1 text-xs text-muted-foreground">{roleLabel}</p>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">
              Offline: who is signed in is checked again when the connection returns.
            </p>
          )}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => router.push('/settings')}>
          <User className="mr-2 h-4 w-4" />
          Profile
        </DropdownMenuItem>
        <DropdownMenuItem disabled={signingOut} onClick={() => void signOutOnce('/login')}>
          <Repeat2 className="mr-2 h-4 w-4" />
          Switch organization
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={signingOut}
          onClick={() => void signOutOnce()}
          className="text-destructive focus:text-destructive"
        >
          <LogOut className="mr-2 h-4 w-4" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function Topbar({
  onMenuClick,
  brand,
}: {
  onMenuClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  brand?: TenantBrand;
} = {}) {
  const { data: session } = useSession();
  const { vertical } = useEntitlements();
  const roleLabel = useWorkspaceRoleLabel();
  // DEV-957 phase 2 (shared till): never the last person's name on a page opened offline.
  const browserOnline = useBrowserOnline();

  return (
    <header className="studio-topbar sticky top-0 z-30 flex min-h-[76px] items-center gap-3 border-b border-border-subtle bg-card/94 px-4 backdrop-blur-xl sm:px-6 xl:px-8">
      {/* Mobile menu button */}
      {onMenuClick && (
        <button
          type="button"
          onClick={onMenuClick}
          className="studio-icon-button lg:hidden"
          aria-label="Open menu"
        >
          <Menu className="h-5 w-5" />
        </button>
      )}

      <WorkspaceBrandLink brand={brand} vertical={vertical} />

      <div className="hidden h-8 w-px bg-border-subtle md:block" />

      <ProjectsShortcut />

      <div className="hidden min-w-0 md:block">
        <span className="block text-xs font-medium text-foreground">
          {browserOnline ? (session?.user?.name ?? 'Workspace') : 'Offline'}
        </span>
        <span className="block max-w-36 truncate text-[11px] text-muted-foreground">
          {browserOnline ? roleLabel : 'Sign-in not checked'}
        </span>
      </div>

      {/* Breadcrumbs */}
      <nav
        aria-label="Breadcrumb"
        className="ml-2 hidden min-w-0 items-center gap-1 overflow-hidden border-l border-border-subtle pl-4 text-xs xl:flex"
      >
        <TopbarBreadcrumbs />
      </nav>

      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {/* Search */}
        <WorkspaceSearch />

        {/* AI assistant */}
        <AskFathomButton />

        {/* Dark mode toggle */}
        <ThemeToggleButton />

        {/* Notifications */}
        <NotificationBell />

        {/* User dropdown */}
        <AccountMenu />
      </div>
    </header>
  );
}

/** Pharmacy and university workspaces have no agency projects destination. */
export function ProjectsShortcut() {
  const { vertical } = useEntitlements();
  if (vertical === 'PHARMACY' || vertical === 'UNIVERSITY') return null;
  return (
    <Link href="/projects" className="studio-icon-button hidden md:flex" aria-label="Open projects">
      <Plus className="h-4 w-4" />
    </Link>
  );
}

type BellNotification = {
  id: string;
  title: string;
  message: string | null;
  createdAt: Date | string;
  isRead: boolean;
  entityType?: string | null;
  entityId?: string | null;
};

/**
 * `touchTarget` draws the bell at the 44px touch size, for a touch-heavy screen such as the
 * pharmacy counter (DEV-1005). Elsewhere it keeps its compact 36px size.
 */
export function NotificationBell({ touchTarget = false }: { touchTarget?: boolean } = {}) {
  const { vertical } = useEntitlements();

  return vertical === 'RESTAURANT' ? (
    <RestaurantNotificationBell touchTarget={touchTarget} />
  ) : (
    <AgencyNotificationBell touchTarget={touchTarget} />
  );
}

/**
 * WHA-1207 — `team.getNotifications` lives under the `hr` module (see
 * PROCEDURE_MODULES), so a package that does not license `hr` — every pharmacy
 * package — answers FORBIDDEN. Derive the key from the same catalog the server
 * gates on rather than repeating the string, so the two cannot drift.
 */
const TEAM_NOTIFICATIONS_MODULE = moduleForProcedure('team.getNotifications');

function AgencyNotificationBell({ touchTarget }: { touchTarget: boolean }) {
  const utils = trpc.useUtils();
  const { enabledModules } = useEntitlements();
  // The 403 is definitive (UX rule 17): don't turn it into a poll. Gate the
  // query on the licence the server checks, so an unlicensed workspace never
  // issues the call at all — not even the one request `retryQuery` would allow.
  const licensed =
    !TEAM_NOTIFICATIONS_MODULE || isModuleGranted(TEAM_NOTIFICATIONS_MODULE, enabledModules);
  const { data: notifications, error } = trpc.team.getNotifications.useQuery(undefined, {
    enabled: licensed,
  });
  // Belt and braces: if the resolved entitlements ever disagree with the
  // server's verdict, honour the server's denial rather than showing a bare
  // empty bell over an error.
  const denied = !licensed || error?.data?.code === 'FORBIDDEN';
  const markRead = trpc.team.markNotificationRead.useMutation({
    // Optimistically flip the single notification to read instead of
    // invalidating (and refetching) the whole notifications list.
    onMutate: async ({ id }) => {
      await utils.team.getNotifications.cancel();
      const prev = utils.team.getNotifications.getData();
      utils.team.getNotifications.setData(undefined, (old) =>
        old?.map((n) => (n.id === id ? { ...n, isRead: true } : n))
      );
      return { prev };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev) utils.team.getNotifications.setData(undefined, ctx.prev);
    },
  });
  const markAllRead = trpc.team.markAllNotificationsRead.useMutation({
    onSuccess: () => utils.team.getNotifications.invalidate(),
  });

  return (
    <NotificationBellView
      touchTarget={touchTarget}
      notifications={denied ? [] : (notifications ?? [])}
      emptyMessage={denied ? 'Notifications are not part of this workspace’s plan' : undefined}
      emptyDetail={denied ? 'Ask your platform administrator to enable the HR module.' : undefined}
      onMarkRead={(id) => markRead.mutate({ id })}
      onMarkAllRead={() => markAllRead.mutate()}
    />
  );
}

const restaurantNotificationInput = { limit: 50, unreadOnly: false } as const;

function RestaurantNotificationBell({ touchTarget }: { touchTarget: boolean }) {
  const utils = trpc.useUtils();
  const { data, error } = trpc.restaurantNotifications.list.useQuery(restaurantNotificationInput);
  // WHA-1181: the poll is denied outright until the signed-in user is linked to
  // a restaurant staff profile. `retryQuery` already stops the retry storm, so
  // all that is left is to say so once instead of showing a bare empty bell.
  const denied = error?.data?.code === 'FORBIDDEN';
  const markRead = trpc.restaurantNotifications.markRead.useMutation({
    onSuccess: () => utils.restaurantNotifications.list.invalidate(restaurantNotificationInput),
  });
  const markAllRead = trpc.restaurantNotifications.markAllRead.useMutation({
    onSuccess: () => utils.restaurantNotifications.list.invalidate(restaurantNotificationInput),
  });
  const notifications =
    data?.items.map((notification) => ({
      id: notification.id,
      title: notification.title,
      message: notification.body,
      createdAt: notification.createdAt,
      isRead: notification.isRead,
      entityType: notification.entityType,
      entityId: notification.entityId,
    })) ?? [];

  return (
    <NotificationBellView
      touchTarget={touchTarget}
      notifications={denied ? [] : notifications}
      emptyMessage={denied ? 'Notifications need a restaurant staff profile' : undefined}
      emptyDetail={denied ? 'Ask an administrator to link your account to staff.' : undefined}
      onMarkRead={(id) => markRead.mutate({ id })}
      onMarkAllRead={() => markAllRead.mutate({})}
    />
  );
}

function NotificationBellView({
  notifications,
  emptyMessage = 'No notifications',
  emptyDetail,
  onMarkRead,
  onMarkAllRead,
  touchTarget = false,
}: {
  touchTarget?: boolean;
  notifications: BellNotification[];
  emptyMessage?: string;
  /** The next step to offer when the empty state is a denial, not an empty inbox. */
  emptyDetail?: string;
  onMarkRead: (id: string) => void;
  onMarkAllRead: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { vertical } = useEntitlements();
  // The pharmacy workspace is used on touch screens: its bell is the 44px size and its
  // panel text is never under 12px. Every other workspace keeps its compact bell.
  const pharmacy = vertical === 'PHARMACY';
  const bigTarget = touchTarget || pharmacy;
  const smallText = pharmacy ? 'text-xs' : 'text-[11px]';
  const unreadCount = notifications.filter((notification) => !notification.isRead).length;

  // The shared popover closes on Escape, on a press outside and when focus leaves, and puts
  // focus back on the bell.
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={`relative flex ${bigTarget ? 'size-11' : 'h-9 w-9'} items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
        aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications'}
      >
        <Bell className="h-[18px] w-[18px]" />
        {unreadCount > 0 && (
          <span
            className={cn(
              'absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 font-bold text-primary-foreground',
              pharmacy ? 'text-xs' : 'text-[10px]'
            )}
          >
            {unreadCount}
          </span>
        )}
      </PopoverTrigger>

      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-[min(20rem,calc(100vw-2rem))] gap-0 rounded-lg border border-border-default bg-card p-0 shadow-lg"
      >
        <>
          <div className="flex items-center justify-between border-b border-border/60 px-4 py-3">
            <h3 className="text-sm font-semibold text-foreground">Notifications</h3>
            {unreadCount > 0 && (
              <button
                onClick={onMarkAllRead}
                className={cn(
                  'flex items-center gap-1 font-medium text-primary hover:underline',
                  smallText
                )}
              >
                <CheckCheck className="h-3 w-3" />
                Mark all read
              </button>
            )}
          </div>
          <div className="max-h-80 overflow-y-auto">
            {!notifications?.length ? (
              <div className="py-10 text-center">
                <Bell className="mx-auto h-8 w-8 text-muted-foreground/20" />
                <p className="mt-2 text-xs text-muted-foreground">{emptyMessage}</p>
                {emptyDetail && (
                  <p
                    className={cn('mx-auto mt-1 max-w-[15rem] text-muted-foreground/70', smallText)}
                  >
                    {emptyDetail}
                  </p>
                )}
              </div>
            ) : (
              notifications.slice(0, 10).map((n) => {
                const href = notificationHref(n);
                const className = cn(
                  'flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-secondary/50 border-b border-border/40 last:border-0',
                  !n.isRead && 'bg-primary/[0.05]',
                  href &&
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'
                );
                const markRead = () => {
                  if (!n.isRead) onMarkRead(n.id);
                };
                const content = (
                  <>
                    {!n.isRead && (
                      <div className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-primary" />
                    )}
                    <div className={cn('flex-1 min-w-0', n.isRead && 'ml-5')}>
                      <p
                        className={cn(
                          'text-xs',
                          n.isRead ? 'text-muted-foreground' : 'text-foreground font-medium'
                        )}
                      >
                        {n.title}
                      </p>
                      <p
                        className={cn(
                          smallText + ' text-muted-foreground mt-0.5',
                          href ? 'wrap-break-word' : 'truncate'
                        )}
                      >
                        {n.message}
                      </p>
                      <p
                        className={cn(
                          pharmacy ? 'text-xs' : 'text-[10px]',
                          'text-muted-foreground/50 mt-1'
                        )}
                      >
                        {formatDistanceToNow(new Date(n.createdAt), { addSuffix: true })}
                      </p>
                    </div>
                  </>
                );
                return href ? (
                  <Link
                    key={n.id}
                    href={href}
                    prefetch={false}
                    className={className}
                    onClick={() => {
                      markRead();
                      setOpen(false);
                    }}
                  >
                    {content}
                  </Link>
                ) : (
                  <button key={n.id} type="button" className={className} onClick={markRead}>
                    {content}
                  </button>
                );
              })
            )}
          </div>
        </>
      </PopoverContent>
    </Popover>
  );
}
