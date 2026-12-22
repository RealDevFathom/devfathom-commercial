import { memberOptionsProcedure } from './member-options';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { Prisma } from '@/generated/prisma/client';
import { can, subjectFromSession } from '@/lib/abac';
import { canEditNote, noteAccess, visibleNoteLinks, type NoteLinks } from '@/lib/notes/access';
import { hasModule } from '@/lib/entitlements';
import { assertProjectAccess } from '../authz';
import { router, protectedProcedure, assertModuleLicensed, type TRPCContext } from '../trpc';
import { logActivity } from '../activity';
import { notify } from '@/lib/notifications';
import { assertInOrganization, workspaceId } from '../org-refs';

const NoteVisibilityEnum = z.enum(['PRIVATE', 'SHARED', 'TEAM']);
const NotePermissionEnum = z.enum(['VIEW', 'EDIT']);

// Tiptap JSON shape — kept loose; the editor produces this.
const tiptapJsonSchema = z.unknown();

function visitNoteLinks(node: unknown, visit: (attrs: Record<string, unknown>) => void) {
  if (!node || typeof node !== 'object') return;
  const n = node as Record<string, unknown>;
  if (n.type === 'noteLink' && n.attrs && typeof n.attrs === 'object') {
    visit(n.attrs as Record<string, unknown>);
  }
  if (Array.isArray(n.content)) {
    for (const child of n.content) visitNoteLinks(child, visit);
  }
}

function extractLinkedNoteIds(doc: unknown): string[] {
  const ids = new Set<string>();
  visitNoteLinks(doc, (attrs) => {
    if (typeof attrs.id === 'string') ids.add(attrs.id);
  });
  return [...ids];
}

// The editor also embeds a copy of the linked title inside the document. Resolve it
// for this viewer on read, including old snapshots and mutation responses.
async function withReadableLinkTitles<T extends { contentJson: Prisma.JsonValue }>(
  tx: Prisma.TransactionClient,
  record: T,
  readable: Prisma.NoteWhereInput
): Promise<T> {
  const ids = extractLinkedNoteIds(record.contentJson);
  if (!ids.length) return record;
  const targets = await tx.note.findMany({
    where: { id: { in: ids }, ...readable },
    select: { id: true, title: true },
  });
  const titles = new Map(targets.map((target) => [target.id, target.title]));
  const contentJson = structuredClone(record.contentJson);
  visitNoteLinks(contentJson, (attrs) => {
    attrs.title = (typeof attrs.id === 'string' && titles.get(attrs.id)) || 'Unavailable note';
  });
  return { ...record, contentJson };
}

/**
 * Extract plain text from Tiptap JSON for search indexing.
 */
function extractPlainText(doc: unknown): string {
  const parts: string[] = [];
  function walk(node: unknown) {
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    if (typeof n.text === 'string') parts.push(n.text);
    if (Array.isArray(n.content)) n.content.forEach(walk);
  }
  walk(doc);
  return parts.join(' ').slice(0, 10000);
}

/**
 * IMP-NOTE-02 — collect user IDs from Tiptap `mention` nodes, in case a future
 * mention extension emits them (attrs.id). A harmless no-op for the current
 * plain-text editor, which has no mention extension.
 */
function extractMentionNodeUserIds(doc: unknown): string[] {
  const ids = new Set<string>();
  function walk(node: unknown) {
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    if (n.type === 'mention' && n.attrs && typeof n.attrs === 'object') {
      const attrs = n.attrs as Record<string, unknown>;
      if (typeof attrs.id === 'string') ids.add(attrs.id);
    }
    if (Array.isArray(n.content)) n.content.forEach(walk);
  }
  walk(doc);
  return Array.from(ids);
}

/**
 * IMP-NOTE-02 — resolve which team members are @mentioned in a note's text.
 *
 * The editor has no Tiptap mention autocomplete, so a mention is just plain
 * text the author types and we resolve on save. Matching is deliberately
 * simple but covers the common forms:
 *   "@FirstnameLastname"  → normalized full name (no spaces)
 *   "@firstname"          → first name (may resolve to several people)
 *   "@local.part"         → email local-part
 *   "@First Last"         → substring match on the full lowercased name
 * Normalization strips non-alphanumerics + lowercases, so "@John.Smith",
 * "@johnsmith" and "@JOHNSMITH" all resolve to John Smith.
 */
function resolveMentionedUserIds(
  text: string,
  team: Array<{ id: string; name: string; email: string }>
): Set<string> {
  const ids = new Set<string>();
  if (!text) return ids;
  const lower = text.toLowerCase();
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

  // Contiguous "@token" runs (no spaces): @johnsmith, @john, @john.smith
  const tokens = new Set<string>();
  for (const m of lower.matchAll(/@([a-z0-9._-]{2,40})/g)) {
    const t = norm(m[1]);
    if (t) tokens.add(t);
  }

  for (const u of team) {
    const full = norm(u.name);
    const first = norm(u.name.trim().split(/\s+/)[0] ?? '');
    const local = norm(u.email.split('@')[0] ?? '');
    if (
      (full && tokens.has(full)) ||
      (local && tokens.has(local)) ||
      (first && tokens.has(first))
    ) {
      ids.add(u.id);
      continue;
    }
    // Spaced full-name form: "@john smith"
    const name = u.name.trim().toLowerCase();
    if (name && lower.includes('@' + name)) ids.add(u.id);
  }
  return ids;
}

/**
 * IMP-NOTE-02 — resolve @mentions and SCOPE them to who can actually see the
 * note, so a PRIVATE note can never leak by mentioning someone without access:
 *   PRIVATE → nobody (the author is excluded below regardless)
 *   SHARED  → only users on the share list
 *   TEAM    → any team member
 * The author is always dropped — no self-mentions / self-notifications.
 */
function computeMentionTargets(opts: {
  contentText: string;
  contentJson: unknown;
  visibility: string;
  authorId: string;
  shareUserIds: string[];
  team: Array<{ id: string; name: string; email: string }>;
}): string[] {
  const resolved = resolveMentionedUserIds(opts.contentText, opts.team);
  for (const id of extractMentionNodeUserIds(opts.contentJson)) resolved.add(id);

  let canSee: (id: string) => boolean;
  if (opts.visibility === 'TEAM') {
    const teamIds = new Set(opts.team.map((u) => u.id));
    canSee = (id) => teamIds.has(id);
  } else if (opts.visibility === 'SHARED') {
    const shareSet = new Set(opts.shareUserIds);
    canSee = (id) => shareSet.has(id);
  } else {
    canSee = () => false; // PRIVATE
  }
  return [...resolved].filter((id) => id !== opts.authorId && canSee(id));
}

// A TEAM grant covers the organization. In a branch-scoped workspace it
// therefore needs the same organization-wide authority as its branch readers.
export async function resolveNoteAccess(ctx: TRPCContext) {
  const user = ctx.session?.user;
  if (!user) throw new TRPCError({ code: 'UNAUTHORIZED' });
  const orgId = workspaceId(ctx);
  const vertical =
    ctx.organization?.vertical ??
    ctx.entitlements.vertical ??
    (
      await ctx.db.organization.findUniqueOrThrow({
        where: { id: orgId },
        select: { vertical: true },
      })
    ).vertical;
  return noteAccess(ctx.db, orgId, user.id, vertical, () =>
    can(subjectFromSession(user), 'restaurant:configure', undefined, {
      db: ctx.db,
      source: 'TRPC',
      ip: ctx.requestMeta.ip,
    })
  );
}

/**
 * IMP-NOTE-01: keep at most this many revisions per note. After each new snapshot
 * is inserted we prune anything beyond the most-recent N, so history stays bounded.
 */
const REVISION_RETENTION = 50;

/**
 * IMP-NOTE-01: snapshot a note's CURRENT (about-to-be-replaced) title/content into
 * a NoteRevision, then prune older snapshots past REVISION_RETENTION. Always run
 * inside the caller's transaction so the snapshot and the update commit atomically.
 */
async function snapshotAndPrune(
  tx: Prisma.TransactionClient,
  current: { id: string; title: string; contentJson: Prisma.JsonValue; contentText: string },
  editedById: string
) {
  await tx.noteRevision.create({
    data: {
      noteId: current.id,
      title: current.title,
      // Note.contentJson is a non-nullable Json column, so this is always a value.
      contentJson: current.contentJson as Prisma.InputJsonValue,
      contentText: current.contentText,
      editedById,
    },
  });
  const stale = await tx.noteRevision.findMany({
    where: { noteId: current.id },
    orderBy: { createdAt: 'desc' },
    skip: REVISION_RETENTION,
    select: { id: true },
  });
  if (stale.length > 0) {
    await tx.noteRevision.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
  }
}

// All three writers take the same tenant-qualified lock before reading the state they replace.
// NO KEY UPDATE remains compatible with the foreign-key locks taken by backlinks.
async function lockNote(tx: Prisma.TransactionClient, id: string, orgId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "notes" WHERE "id" = ${id} AND "organizationId" = ${orgId}
    FOR NO KEY UPDATE
  `;
  if (!rows.length) throw new TRPCError({ code: 'NOT_FOUND' });
}

function checkVersion(current: Date, expected: Date) {
  if (current.getTime() !== expected.getTime()) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'This note changed. Review the latest version and try again.',
    });
  }
}

function nextVersion(current: Date) {
  const now = new Date();
  return current >= now ? new Date(current.getTime() + 1) : now;
}

/**
 * Shared list-row projection so `list` and `notesMentioningMe` return the exact
 * same shape — and therefore the same inferred client type, letting the UI
 * render both with one row component.
 */
const noteListSelect = {
  id: true,
  title: true,
  visibility: true,
  authorId: true,
  projectId: true,
  clientId: true,
  updatedAt: true,
  createdAt: true,
  author: { select: { id: true, name: true, avatar: true } },
} satisfies Prisma.NoteSelect;

type NoteContext = TRPCContext & { session: NonNullable<TRPCContext['session']> };

async function authorizeLinks(ctx: NoteContext, links?: Partial<NoteLinks>) {
  if (links?.clientId !== undefined) assertModuleLicensed(ctx, 'clients');
  if (links?.projectId !== undefined) {
    assertModuleLicensed(ctx, 'projects');
    if (links.projectId) await assertProjectAccess(ctx, links.projectId);
  }
}

function visibleLinks<T extends NoteLinks>(
  ctx: NoteContext,
  rows: T[],
  db: Prisma.TransactionClient = ctx.db
) {
  return visibleNoteLinks(db, rows, {
    userId: ctx.session.user.id,
    admin: ctx.session.user.role === 'ADMIN',
    projectsEnabled: hasModule(ctx.entitlements, 'projects'),
    clientsEnabled: hasModule(ctx.entitlements, 'clients'),
  });
}

export const notesRouter = router({
  memberOptions: memberOptionsProcedure,
  /**
   * List notes the current user can see, with optional filters.
   * - scope=mine        → only authored by me
   * - scope=shared      → shared/team notes I didn't author
   * - scope=all         → everything visible to me (default)
   * - projectId/clientId→ scope to a specific entity
   */
  list: protectedProcedure
    .input(
      z
        .object({
          scope: z.enum(['mine', 'shared', 'all']).default('all'),
          projectId: z.string().optional(),
          clientId: z.string().optional(),
          search: z.string().optional(),
          limit: z.number().int().positive().optional(),
          cursor: z.string().optional(),
        })
        .optional()
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const access = await resolveNoteAccess(ctx);
      await authorizeLinks(ctx, input);
      const scope = input?.scope ?? 'all';
      const take = input?.limit ? Math.min(input.limit, 1000) : undefined;

      const where: Prisma.NoteWhereInput = {
        AND: [
          access.where,
          ...(scope === 'mine' ? [{ authorId: userId }] : []),
          ...(scope === 'shared' ? [{ NOT: { authorId: userId } }] : []),
          ...(input?.projectId ? [{ projectId: input.projectId }] : []),
          ...(input?.clientId ? [{ clientId: input.clientId }] : []),
          ...(input?.search
            ? [
                {
                  OR: [
                    { title: { contains: input.search, mode: 'insensitive' as const } },
                    { contentText: { contains: input.search, mode: 'insensitive' as const } },
                  ],
                },
              ]
            : []),
        ],
      };

      return visibleLinks(
        ctx,
        await ctx.db.note.findMany({
          where,
          orderBy: { updatedAt: 'desc' },
          take,
          ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
          select: noteListSelect,
        })
      );
    }),

  /**
   * IMP-NOTE-02: notes that @mention the caller, newest first. Still gated by
   * visibility — a NoteMention is only ever persisted for someone who can see
   * the note, but we re-check here as defense-in-depth (e.g. if a note later
   * flips to PRIVATE without its mention rows being re-derived).
   */
  notesMentioningMe: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id;
    const access = await resolveNoteAccess(ctx);
    return visibleLinks(
      ctx,
      await ctx.db.note.findMany({
        where: {
          AND: [access.where, { mentions: { some: { userId } } }],
        },
        orderBy: { updatedAt: 'desc' },
        select: noteListSelect,
      })
    );
  }),

  /**
   * Get a single note by id with full content + backlinks.
   * A missing note and a note outside the reader's scope have the same result.
   */
  getById: protectedProcedure.input(z.object({ id: z.string() })).query(async ({ ctx, input }) => {
    const userId = ctx.session.user.id;
    const access = await resolveNoteAccess(ctx);

    const note = await ctx.db.note.findFirst({
      where: { id: input.id, ...access.where },
      include: {
        author: { select: { id: true, name: true, avatar: true } },
        shares: {
          include: { user: { select: { id: true, name: true, avatar: true } } },
        },
        // IMP-NOTE-02: people @mentioned in this note (already scoped to who can
        // see it). Safe to return to any viewer who passed the visibility check.
        mentions: {
          include: { user: { select: { id: true, name: true, avatar: true } } },
          orderBy: { createdAt: 'asc' },
        },
        // Outgoing forward-links and incoming backlinks
        linksFrom: {
          where: { toNote: access.where },
          include: {
            // IMP-NOTE-04: include the viewer's own share row so SHARED links can
            // be resolved against their actual access instead of being dropped.
            toNote: {
              select: {
                id: true,
                title: true,
                authorId: true,
                visibility: true,
                shares: { where: { userId }, select: { userId: true } },
              },
            },
          },
        },
        linksTo: {
          where: { fromNote: access.where },
          include: {
            fromNote: {
              select: {
                id: true,
                title: true,
                authorId: true,
                visibility: true,
                shares: { where: { userId }, select: { userId: true } },
              },
            },
          },
        },
      },
    });

    if (!note) throw new TRPCError({ code: 'NOT_FOUND' });

    return withReadableLinkTitles(
      ctx.db,
      {
        ...(await visibleLinks(ctx, [note]))[0],
        editable: canEditNote(note, userId, access.teamWide),
      },
      access.where
    );
  }),

  /**
   * Search notes by title for the [[ autocomplete in the editor.
   * Returns minimal data, capped at 10 results.
   */
  search: protectedProcedure
    .input(z.object({ query: z.string() }))
    .query(async ({ ctx, input }) => {
      const q = input.query.trim();
      if (q.length === 0) return [];
      const access = await resolveNoteAccess(ctx);

      return ctx.db.note.findMany({
        where: {
          AND: [access.where, { title: { contains: q, mode: 'insensitive' } }],
        },
        orderBy: { updatedAt: 'desc' },
        take: 10,
        select: { id: true, title: true },
      });
    }),

  /**
   * Create a new note. Defaults to PRIVATE visibility.
   * Optional projectId/clientId attaches the note to that entity.
   */
  create: protectedProcedure
    .input(
      z.object({
        title: z.string().min(1).default('Untitled'),
        contentJson: tiptapJsonSchema.optional(),
        visibility: NoteVisibilityEnum.default('PRIVATE'),
        projectId: z.string().optional(),
        clientId: z.string().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const access = await resolveNoteAccess(ctx);
      const orgId = workspaceId(ctx);
      await authorizeLinks(ctx, input);
      await assertInOrganization(ctx.db.project, orgId, [input.projectId]);
      await assertInOrganization(ctx.db.client, orgId, [input.clientId]);
      const contentJson = input.contentJson ?? { type: 'doc', content: [{ type: 'paragraph' }] };
      const contentText = extractPlainText(contentJson);

      const note = await ctx.db.note.create({
        data: {
          title: input.title,
          contentJson: contentJson as Prisma.InputJsonValue,
          contentText,
          authorId: userId,
          visibility: input.visibility,
          projectId: input.projectId,
          clientId: input.clientId,
        },
      });

      // IMP-NOTE-02: derive @mentions and notify them. A brand-new note has no
      // shares yet, so PRIVATE/SHARED resolve to nobody; only a TEAM note can
      // mention people at creation time. All targets are "new" → notify all.
      const team = await ctx.db.user.findMany({
        select: { id: true, name: true, email: true },
      });
      const mentionIds = computeMentionTargets({
        contentText,
        contentJson,
        visibility: input.visibility,
        authorId: userId,
        shareUserIds: [],
        team,
      });
      if (mentionIds.length > 0) {
        await ctx.db.noteMention.createMany({
          data: mentionIds.map((uid) => ({ noteId: note.id, userId: uid })),
          skipDuplicates: true,
        });
        notify(ctx.db, mentionIds, {
          type: 'mention',
          title: 'You were mentioned in a note',
          message: `${ctx.session.user.name} mentioned you in a note`,
          entityType: 'Note',
          entityId: note.id,
        });
      }

      // Only team-visible notes produce feed entries — private notes should stay private.
      if (input.visibility !== 'PRIVATE') {
        logActivity(ctx.db, userId, {
          type: 'note_created',
          message: 'created a note',
          entityType: 'Note',
          entityId: note.id,
        });
      }
      return withReadableLinkTitles(ctx.db, note, access.where);
    }),

  /**
   * Update a note's title/content/visibility/attachments.
   * Re-syncs the NoteLink backlink table from the new content.
   */
  update: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        title: z.string().min(1).optional(),
        contentJson: tiptapJsonSchema.optional(),
        visibility: NoteVisibilityEnum.optional(),
        projectId: z.string().nullable().optional(),
        clientId: z.string().nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const access = await resolveNoteAccess(ctx);
      const orgId = workspaceId(ctx);
      await authorizeLinks(ctx, input);
      await assertInOrganization(ctx.db.project, orgId, [input.projectId]);
      await assertInOrganization(ctx.db.client, orgId, [input.clientId]);

      // Apply update + resync backlinks + mentions atomically
      const { note: updated, toAdd } = await ctx.db.$transaction(async (tx) => {
        await lockNote(tx, input.id, orgId);

        const existing = await tx.note.findFirst({
          where: { id: input.id, organizationId: orgId, ...(!access.teamWide && access.where) },
          include: { shares: true, mentions: true },
        });
        if (!existing) throw new TRPCError({ code: 'NOT_FOUND' });
        if (!canEditNote(existing, userId, access.teamWide))
          throw new TRPCError({ code: 'FORBIDDEN' });

        const isAuthorOrAdmin = existing.authorId === userId || ctx.session.user.role === 'ADMIN';
        const changesVisibility =
          input.visibility !== undefined && input.visibility !== existing.visibility;
        const changesProject =
          input.projectId !== undefined && input.projectId !== existing.projectId;
        const changesClient = input.clientId !== undefined && input.clientId !== existing.clientId;
        if ((changesVisibility || changesProject || changesClient) && !isAuthorOrAdmin) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only the note author can change its visibility or linked project/client.',
          });
        }

        const data: Prisma.NoteUpdateInput = { updatedAt: nextVersion(existing.updatedAt) };
        if (input.title !== undefined) data.title = input.title;
        if (input.visibility !== undefined) data.visibility = input.visibility;
        if (input.projectId !== undefined) {
          data.project = input.projectId
            ? { connect: { id: input.projectId } }
            : { disconnect: true };
        }
        if (input.clientId !== undefined) {
          data.client = input.clientId ? { connect: { id: input.clientId } } : { disconnect: true };
        }

        let linkedIds: string[] | null = null;
        if (input.contentJson !== undefined) {
          data.contentJson = input.contentJson as Prisma.InputJsonValue;
          data.contentText = extractPlainText(input.contentJson);
          linkedIds = extractLinkedNoteIds(input.contentJson);
        }

        const team = await tx.user.findMany({
          where: { organizationId: orgId },
          select: { id: true, name: true, email: true },
        });
        const effectiveText =
          input.contentJson !== undefined
            ? extractPlainText(input.contentJson)
            : existing.contentText;
        const effectiveJson =
          input.contentJson !== undefined ? input.contentJson : existing.contentJson;
        const targets = computeMentionTargets({
          contentText: effectiveText,
          contentJson: effectiveJson,
          visibility: input.visibility ?? existing.visibility,
          authorId: existing.authorId,
          shareUserIds: existing.shares.map((share) => share.userId),
          team,
        });
        const targetSet = new Set(targets);
        const existingMentionIds = existing.mentions.map((mention) => mention.userId);
        const existingSet = new Set(existingMentionIds);
        const toAdd = targets.filter((id) => !existingSet.has(id));
        const toRemove = existingMentionIds.filter((id) => !targetSet.has(id));

        const titleChanged = input.title !== undefined && input.title !== existing.title;
        const contentChanged =
          input.contentJson !== undefined &&
          JSON.stringify(input.contentJson) !== JSON.stringify(existing.contentJson);

        // IMP-NOTE-01: snapshot the CURRENT content BEFORE it's overwritten, so
        // this edit is diffable and restorable. Runs in the same transaction as
        // the update, then prunes to the most recent REVISION_RETENTION.
        if (titleChanged || contentChanged) {
          await snapshotAndPrune(tx, existing, userId);
        }

        const note = await tx.note.update({
          where: { id: input.id, organizationId: orgId },
          data,
        });

        if (linkedIds !== null) {
          await tx.noteLink.deleteMany({ where: { fromNoteId: note.id } });
          if (linkedIds.length > 0) {
            // Filter out self-links and any IDs that don't exist
            const validIds = await tx.note.findMany({
              where: {
                id: { in: linkedIds.filter((id) => id !== note.id) },
                organizationId: orgId,
              },
              select: { id: true },
            });
            if (validIds.length > 0) {
              await tx.noteLink.createMany({
                data: validIds.map((v) => ({ fromNoteId: note.id, toNoteId: v.id })),
                skipDuplicates: true,
              });
            }
          }
        }

        if (toRemove.length > 0) {
          await tx.noteMention.deleteMany({
            where: { noteId: note.id, userId: { in: toRemove } },
          });
        }
        if (toAdd.length > 0) {
          await tx.noteMention.createMany({
            data: toAdd.map((uid) => ({ noteId: note.id, userId: uid })),
            skipDuplicates: true,
          });
        }
        return { note, toAdd };
      });

      // Notify only the newly added mentions (fire-and-forget, post-commit).
      if (toAdd.length > 0) {
        notify(ctx.db, toAdd, {
          type: 'mention',
          title: 'You were mentioned in a note',
          message: `${ctx.session.user.name} mentioned you in a note`,
          entityType: 'Note',
          entityId: updated.id,
        });
      }

      return withReadableLinkTitles(ctx.db, (await visibleLinks(ctx, [updated]))[0], access.where);
    }),

  /**
   * IMP-NOTE-01: list a note's version history, newest first. Access-checked with
   * the same visibility gate as `getById` — anyone who can see the note can see
   * who edited it and when (not the full content; that's `getRevision`).
   */
  getNoteRevisions: protectedProcedure
    .input(z.object({ noteId: z.string() }))
    .query(async ({ ctx, input }) => {
      const access = await resolveNoteAccess(ctx);
      const readable = access.where;
      const note = await ctx.db.note.findFirst({
        where: { id: input.noteId, ...readable },
        select: { id: true },
      });
      if (!note) throw new TRPCError({ code: 'NOT_FOUND' });
      return ctx.db.noteRevision.findMany({
        where: { noteId: input.noteId, note: readable },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          title: true,
          createdAt: true,
          editedBy: { select: { id: true, name: true } },
        },
      });
    }),

  /**
   * IMP-NOTE-01: full content of a single revision, for the read-only preview.
   * Access-checked via the revision's parent note (same visibility gate).
   */
  getRevision: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const access = await resolveNoteAccess(ctx);
      const rev = await ctx.db.noteRevision.findFirst({
        where: { id: input.id, note: access.where },
        include: { editedBy: { select: { id: true, name: true } } },
      });
      if (!rev) throw new TRPCError({ code: 'NOT_FOUND' });
      return withReadableLinkTitles(ctx.db, rev, access.where);
    }),

  /**
   * IMP-NOTE-01: restore a note to a previous revision. Author/admin only (the
   * same gate as deleting or changing visibility). The CURRENT content is itself
   * snapshotted first, so a restore is undoable. Re-derives @mentions + backlinks
   * from the restored content so the note's derived tables stay consistent; no
   * mention notifications are sent on restore (we don't re-ping people for old
   * content).
   */
  restoreRevision: protectedProcedure
    .input(z.object({ id: z.string(), expectedUpdatedAt: z.date() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const access = await resolveNoteAccess(ctx);
      const orgId = workspaceId(ctx);
      return ctx.db.$transaction(async (tx) => {
        const readable = access.where;
        const parent = await tx.noteRevision.findFirst({
          where: { id: input.id, note: readable },
          select: { noteId: true },
        });
        if (!parent) throw new TRPCError({ code: 'NOT_FOUND' });
        await lockNote(tx, parent.noteId, orgId);
        const note = await tx.note.findFirst({
          where: { id: parent.noteId, organizationId: orgId, ...readable },
          include: { shares: true, mentions: true },
        });
        if (!note) throw new TRPCError({ code: 'NOT_FOUND' });

        if (note.authorId !== userId && ctx.session.user.role !== 'ADMIN') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only the note author can restore a previous version.',
          });
        }

        checkVersion(note.updatedAt, input.expectedUpdatedAt);
        const rev = await tx.noteRevision.findFirst({ where: { id: input.id, noteId: note.id } });
        if (!rev) throw new TRPCError({ code: 'NOT_FOUND' });

        // Re-derive @mentions for the restored content, scoped to the note's
        // current visibility/shares (mirrors `update`). The author is always
        // dropped inside computeMentionTargets.
        const team = await tx.user.findMany({
          select: { id: true, name: true, email: true },
        });
        const targets = computeMentionTargets({
          contentText: rev.contentText,
          contentJson: rev.contentJson,
          visibility: note.visibility,
          authorId: note.authorId,
          shareUserIds: note.shares.map((s) => s.userId),
          team,
        });
        const targetSet = new Set(targets);
        const existingMentionIds = note.mentions.map((m) => m.userId);
        const existingSet = new Set(existingMentionIds);
        const toAdd = targets.filter((id) => !existingSet.has(id));
        const toRemove = existingMentionIds.filter((id) => !targetSet.has(id));
        const linkedIds = extractLinkedNoteIds(rev.contentJson);

        // Snapshot the CURRENT content first so the restore is itself undoable.
        await snapshotAndPrune(tx, note, userId);

        const next = await tx.note.update({
          where: { id: note.id },
          data: {
            updatedAt: nextVersion(note.updatedAt),
            title: rev.title,
            contentJson: rev.contentJson as Prisma.InputJsonValue,
            contentText: rev.contentText,
          },
        });

        // Resync backlinks from the restored content.
        await tx.noteLink.deleteMany({ where: { fromNoteId: note.id } });
        if (linkedIds.length > 0) {
          const validIds = await tx.note.findMany({
            where: { id: { in: linkedIds.filter((id) => id !== note.id) } },
            select: { id: true },
          });
          if (validIds.length > 0) {
            await tx.noteLink.createMany({
              data: validIds.map((v) => ({ fromNoteId: note.id, toNoteId: v.id })),
              skipDuplicates: true,
            });
          }
        }

        // Resync mentions to match the restored content.
        if (toRemove.length > 0) {
          await tx.noteMention.deleteMany({
            where: { noteId: note.id, userId: { in: toRemove } },
          });
        }
        if (toAdd.length > 0) {
          await tx.noteMention.createMany({
            data: toAdd.map((uid) => ({ noteId: note.id, userId: uid })),
            skipDuplicates: true,
          });
        }

        return withReadableLinkTitles(tx, (await visibleLinks(ctx, [next], tx))[0], access.where);
      });
    }),

  delete: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const note = await ctx.db.note.findUnique({ where: { id: input.id } });
      if (!note) throw new TRPCError({ code: 'NOT_FOUND' });
      if (note.authorId !== userId && ctx.session.user.role !== 'ADMIN') {
        throw new TRPCError({ code: 'FORBIDDEN' });
      }
      await ctx.db.note.delete({ where: { id: input.id } });
      return { success: true };
    }),

  /**
   * Replace the share list for a note. Only the author can change shares.
   */
  setShares: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        expectedUpdatedAt: z.date(),
        publishPrivate: z.boolean().default(false),
        shares: z.array(z.object({ userId: z.string(), permission: NotePermissionEnum })),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const access = await resolveNoteAccess(ctx);
      const orgId = workspaceId(ctx);
      const result = await ctx.db.$transaction(async (tx) => {
        await lockNote(tx, input.id, orgId);
        const note = await tx.note.findFirst({
          where: { id: input.id, organizationId: orgId, ...access.where },
          select: {
            authorId: true,
            visibility: true,
            updatedAt: true,
            _count: { select: { shares: true } },
          },
        });
        if (!note) throw new TRPCError({ code: 'NOT_FOUND' });
        if (note.authorId !== userId) throw new TRPCError({ code: 'FORBIDDEN' });
        checkVersion(note.updatedAt, input.expectedUpdatedAt);
        const recipients = input.shares.map((share) => share.userId);
        await assertInOrganization(tx.user, orgId, recipients);
        await tx.noteShare.deleteMany({ where: { noteId: input.id } });
        if (input.shares.length) {
          await tx.noteShare.createMany({
            data: input.shares.map((share) => ({ noteId: input.id, ...share })),
            skipDuplicates: true,
          });
        }
        const visibility =
          input.publishPrivate && recipients.length && note.visibility === 'PRIVATE'
            ? 'SHARED'
            : note.visibility;
        const updated = await tx.note.update({
          where: { id: input.id },
          data: { updatedAt: nextVersion(note.updatedAt), visibility },
          select: { updatedAt: true },
        });
        if (visibility !== 'TEAM') {
          await tx.noteMention.deleteMany({
            where: {
              noteId: input.id,
              ...(visibility === 'SHARED' ? { userId: { notIn: recipients } } : {}),
            },
          });
        }
        return {
          updatedAt: updated.updatedAt,
          newlyShared: visibility !== 'PRIVATE' && !note._count.shares && recipients.length > 0,
        };
      });
      if (result.newlyShared) {
        logActivity(ctx.db, userId, {
          type: 'note_shared',
          message: 'shared a note',
          entityType: 'Note',
          entityId: input.id,
        });
      }
      return { success: true, updatedAt: result.updatedAt };
    }),
});
