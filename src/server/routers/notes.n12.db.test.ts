/** @vitest-environment node */
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/notifications', () => ({ notify: vi.fn() }));
vi.mock('@/server/audit', () => ({
  recordAudit: vi.fn(),
  annotateAudit: vi.fn(),
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
}));

import { createAssistantHelpers } from '@/lib/ai/context';
import { buildInsightsTools } from '@/lib/ai/tools/insights';
import { buildNotesTools } from '@/lib/ai/tools/notes';
import { verticalForModuleKey } from '@/lib/module-catalog';
import { withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { dashboardRouter } from './dashboard';
import { notesRouter, resolveNoteAccess } from './notes';
import { searchRouter } from './search';
import type { TRPCContext } from '../trpc';

const url = process.env.TEST_DATABASE_URL;
const org = 'n12_' + randomUUID();
const author = org + '_author';
const viewer = org + '_viewer';
const admin = org + '_admin';
const doc = (text: string) => ({ type: 'doc', content: [{ type: 'text', text }] });

function asUser<T>(
  userId: string,
  run: (
    notes: ReturnType<typeof notesRouter.createCaller>,
    dashboard: ReturnType<typeof dashboardRouter.createCaller>,
    tx: ScopedDb,
    ctx: TRPCContext
  ) => Promise<T>
) {
  return withTenantDb(
    org,
    async (tx) => {
      const organization = await tx.organization.findUniqueOrThrow({
        where: { id: org },
        select: { id: true, vertical: true },
      });
      const ctx = {
        db: tx,
        session: {
          expires: 'later',
          user: {
            id: userId,
            name: 'Fixture',
            role: userId === admin ? 'ADMIN' : 'EMPLOYEE',
            department: 'ENGINEERING',
            status: 'ACTIVE',
            organizationId: org,
          },
        },
        organization,
        entitlements: { organizationId: org, enabledModules: ['notes'], modules: [], limits: {} },
        support: null,
        audit: { detail: {} },
        requestMeta: { ip: null, userAgent: null },
      } as never;
      return run(notesRouter.createCaller(ctx), dashboardRouter.createCaller(ctx), tx, ctx);
    },
    { userId }
  );
}

const createNote = (visibility: 'PRIVATE' | 'SHARED' | 'TEAM') =>
  asUser(author, (notes) =>
    notes.create({ title: 'Fixture note', contentJson: doc('First draft'), visibility })
  );

describe.skipIf(!url)('N12 note visibility and versions', () => {
  let sql: Client;
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== url)
      throw new Error(
        'Set DATABASE_URL and TEST_DATABASE_URL to the same disposable runtime database'
      );
    sql = new Client({ connectionString: url });
    await sql.connect();
    const roles = await sql.query(
      `SELECT r.rolsuper, r.rolbypassrls FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba OR r.rolname=current_user WHERE d.datname=current_database()`
    );
    expect(roles.rows).toEqual([
      { rolsuper: false, rolbypassrls: false },
      { rolsuper: false, rolbypassrls: false },
    ]);
    expect((await sql.query('SHOW server_version_num')).rows[0].server_version_num).toMatch(/^16/);
    await sql.query("SELECT set_config('app.current_organization_id',$1,false)", [org]);
    await sql.query(
      'INSERT INTO organizations (id,slug,"legalName","displayName","updatedAt") VALUES ($1,$1,$1,$1,now())',
      [org]
    );
    await sql.query(
      `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$1,'ENGINEERING','Fixture',now())`,
      [org]
    );
    for (const id of [author, viewer, admin]) {
      await sql.query(
        `INSERT INTO users (id,"organizationId", name,email,department,title,role,"updatedAt") VALUES ($1,$2,'Fixture',$3,'ENGINEERING','Fixture',$4,now())`,
        [id, org, id + '@example.test', id === admin ? 'ADMIN' : 'EMPLOYEE']
      );
    }
  });
  afterAll(async () => {
    try {
      await sql?.query('DELETE FROM activities WHERE "organizationId"=$1', [org]);
      await sql?.query('DELETE FROM organizations WHERE id=$1', [org]);
    } finally {
      await sql?.end();
    }
  });

  it.each(['PHARMACY', verticalForModuleKey('restaurant-core')] as const)(
    'refuses TEAM-only notes to branch-restricted %s staff',
    async (vertical) => {
      if (!vertical) throw new Error('Restaurant Core must have an owning vertical');
      await sql.query('UPDATE organizations SET vertical=$1 WHERE id=$2', [vertical, org]);
      const branchId = org + '_branch_' + vertical;
      try {
        await asUser(author, async (_n, _d, tx) => {
          if (vertical === 'PHARMACY') {
            await tx.pharmacyBranch.create({
              data: {
                id: branchId,
                name: 'Test branch',
                code: 'N12',
                city: 'Fixture',
                addressLine: 'Test street',
                provinceCode: 'PB',
              },
            });
            await tx.pharmacyBranchAssignment.create({ data: { branchId, userId: viewer } });
          } else {
            await tx.restaurantBranch.create({ data: { id: branchId, name: 'Test branch' } });
            await tx.restaurantBranchAssignment.create({ data: { branchId, userId: viewer } });
          }
        });
        // Check the admission decision before attempting a read of any protected record.
        const access = await asUser(viewer, (_n, _d, _tx, ctx) => resolveNoteAccess(ctx));
        expect(access.teamWide).toBe(false);
        const team = await createNote('TEAM');
        const title = `Published ${vertical} fixture`;
        const edit = await asUser(author, (n) => n.update({ id: team.id, title }));
        const [rev] = await asUser(author, (n) => n.getNoteRevisions({ noteId: team.id }));
        const missing = { code: 'NOT_FOUND', message: 'NOT_FOUND' };
        await expect(asUser(viewer, (n) => n.getById({ id: team.id }))).rejects.toMatchObject(
          missing
        );
        await expect(asUser(viewer, (n) => n.getById({ id: 'absent' }))).rejects.toMatchObject(
          missing
        );
        await expect(asUser(viewer, (n) => n.getRevision({ id: rev!.id }))).rejects.toMatchObject(
          missing
        );
        await expect(
          asUser(viewer, (n) => n.getNoteRevisions({ noteId: team.id }))
        ).rejects.toMatchObject(missing);
        await expect(
          asUser(viewer, (n) =>
            n.restoreRevision({ id: rev!.id, expectedUpdatedAt: edit.updatedAt })
          )
        ).rejects.toMatchObject(missing);
        await expect(
          asUser(viewer, (n) => n.update({ id: team.id, title: 'Second edit' }))
        ).rejects.toMatchObject(missing);
        expect((await asUser(viewer, (n) => n.list())).map((row) => row.id)).not.toContain(team.id);
        expect(await asUser(viewer, (n) => n.search({ query: title }))).toEqual([]);
        const globalSearch = (userId: string, query: string) =>
          asUser(userId, (_n, _d, _tx, ctx) => searchRouter.createCaller(ctx).global({ query }));
        expect((await globalSearch(viewer, title)).notes).toEqual([]);
        expect(
          (await asUser(viewer, (_n, d) => d.getRecentActivity())).map((row) => row.entityId)
        ).not.toContain(team.id);
        expect(await asUser(author, (n) => n.getById({ id: team.id }))).toMatchObject({
          id: team.id,
        });
        await asUser(author, (n) =>
          n.setShares({
            id: team.id,
            expectedUpdatedAt: edit.updatedAt,
            shares: [{ userId: viewer, permission: 'VIEW' }],
          })
        );
        expect(await asUser(viewer, (n) => n.getById({ id: team.id }))).toMatchObject({
          id: team.id,
          editable: false,
        });
        expect((await globalSearch(viewer, title)).notes).toMatchObject([{ id: team.id }]);
      } finally {
        await sql.query("UPDATE organizations SET vertical='AGENCY' WHERE id=$1", [org]);
      }
    }
  );

  it('advances the note version on an accepted share-list replacement', async () => {
    const note = await createNote('SHARED');
    await asUser(author, (notes) =>
      notes.setShares({
        id: note.id,
        expectedUpdatedAt: note.updatedAt,
        shares: [{ userId: viewer, permission: 'VIEW' }],
      })
    );
    const saved = await asUser(author, (notes) => notes.getById({ id: note.id }));
    expect(saved.updatedAt.getTime()).toBeGreaterThan(note.updatedAt.getTime());
    expect(saved.shares.map((s) => s.userId)).toEqual([viewer]);
  });

  it('keeps a staged share private and publishes only with the current version', async () => {
    const note = await createNote('PRIVATE');
    const shares = [{ userId: viewer, permission: 'VIEW' as const }];
    const staged = await asUser(author, (n) =>
      n.setShares({ id: note.id, expectedUpdatedAt: note.updatedAt, shares })
    );
    await expect(
      asUser(author, (n) =>
        n.setShares({
          id: note.id,
          expectedUpdatedAt: note.updatedAt,
          shares,
          publishPrivate: true,
        })
      )
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(asUser(viewer, (n) => n.getById({ id: note.id }))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const feed = await asUser(author, (_n, d) => d.getRecentActivity());
    expect(feed.map((entry) => entry.entityId)).not.toContain(note.id);
    await asUser(author, (n) =>
      n.setShares({
        id: note.id,
        expectedUpdatedAt: staged.updatedAt,
        shares,
        publishPrivate: true,
      })
    );
    expect(await asUser(viewer, (n) => n.getById({ id: note.id }))).toMatchObject({
      visibility: 'SHARED',
      editable: false,
    });
  });

  it('keeps a readable shared revision read-only for a non-author', async () => {
    const original = await createNote('SHARED');
    const edited = await asUser(author, (n) => n.update({ id: original.id, title: 'Edited' }));
    const saved = await asUser(author, (n) =>
      n.setShares({
        id: original.id,
        expectedUpdatedAt: edited.updatedAt,
        shares: [{ userId: viewer, permission: 'VIEW' }],
      })
    );
    const [revision] = await asUser(viewer, (n) => n.getNoteRevisions({ noteId: original.id }));
    expect(await asUser(viewer, (n) => n.getRevision({ id: revision!.id }))).toMatchObject({
      title: original.title,
    });
    await expect(
      asUser(viewer, (n) =>
        n.restoreRevision({ id: revision!.id, expectedUpdatedAt: saved.updatedAt })
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects a stale browser save after the assistant revokes a share', async () => {
    const title = randomUUID();
    const original = await asUser(author, (n) => n.create({ title, visibility: 'SHARED' }));
    const shares = [{ userId: viewer, permission: 'EDIT' as const }];
    const saved = await asUser(author, (n) =>
      n.setShares({ id: original.id, expectedUpdatedAt: original.updatedAt, shares })
    );
    const tools = buildNotesTools(
      createAssistantHelpers({
        organizationId: org,
        userId: author,
        role: 'EMPLOYEE',
        vertical: 'AGENCY',
      })
    );
    await expect(
      tools.setNoteShares.execute!(
        { title, shares: [] },
        { toolCallId: 'revoke', messages: [], context: {} }
      )
    ).resolves.toMatchObject({ sharedWith: [] });
    await expect(
      asUser(author, (n) =>
        n.setShares({ id: original.id, expectedUpdatedAt: saved.updatedAt, shares })
      )
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(asUser(viewer, (n) => n.getById({ id: original.id }))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('only notifies assistant share recipients who can read the note', async () => {
    const helpers = createAssistantHelpers({
      organizationId: org,
      userId: author,
      role: 'EMPLOYEE',
      vertical: 'AGENCY',
    });
    const person = {
      id: viewer,
      name: 'Recipient',
      title: 'Fixture',
      department: 'ENGINEERING',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
    };
    helpers.resolvePerson = async () => ({ kind: 'resolved', value: person });
    const notifyUsers = vi.fn();
    const activity = vi.fn();
    const tools = buildNotesTools({ ...helpers, notifyUsers, activity });
    for (const visibility of ['PRIVATE', 'SHARED'] as const) {
      const title = randomUUID();
      const note = await asUser(author, (n) => n.create({ title, visibility }));
      await expect(
        tools.setNoteShares.execute!(
          { title, shares: [{ person: person.name, permission: 'VIEW' }] },
          { toolCallId: 'share', messages: [], context: {} }
        )
      ).resolves.toMatchObject({ sharedWith: [{ name: person.name, permission: 'VIEW' }] });
      if (visibility === 'PRIVATE') {
        expect(notifyUsers).not.toHaveBeenCalled();
        expect(activity).not.toHaveBeenCalled();
      } else {
        expect(notifyUsers).toHaveBeenCalledWith(
          [viewer],
          expect.objectContaining({
            entityId: note.id,
            message: expect.not.stringContaining(title),
          })
        );
        expect(activity).toHaveBeenCalledWith(expect.objectContaining({ entityId: note.id }));
      }
    }
  });

  it('accepts only one replacement based on the same share list', async () => {
    const note = await createNote('SHARED');
    const save = (userId: string) =>
      asUser(author, (notes) =>
        notes.setShares({
          id: note.id,
          expectedUpdatedAt: note.updatedAt,
          shares: [{ userId, permission: 'VIEW' }],
        })
      );
    const results = await Promise.allSettled([save(viewer), save(admin)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { code: 'CONFLICT' },
    });
    const saved = await asUser(author, (notes) => notes.getById({ id: note.id }));
    expect(saved.shares.map((s) => s.userId)).toEqual([
      results[0].status === 'fulfilled' ? viewer : admin,
    ]);
  });

  it('protects an accepted edit during restore and snapshots it on a fresh restore', async () => {
    const first = await createNote('TEAM');
    const second = await asUser(author, (notes) =>
      notes.update({ id: first.id, contentJson: doc('Second draft') })
    );
    const [revision] = await asUser(author, (notes) =>
      notes.getNoteRevisions({ noteId: first.id })
    );
    const latest = await asUser(viewer, (notes) =>
      notes.update({ id: first.id, contentJson: doc('Accepted edit') })
    );
    await expect(
      asUser(admin, (notes) =>
        notes.restoreRevision({ id: revision!.id, expectedUpdatedAt: second.updatedAt })
      )
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const restored = await asUser(admin, (notes) =>
      notes.restoreRevision({ id: revision!.id, expectedUpdatedAt: latest.updatedAt })
    );
    expect(restored.contentText).toBe('First draft');
    expect(
      await asUser(author, (_n, _d, tx) =>
        tx.noteRevision.count({ where: { noteId: first.id, contentText: 'Accepted edit' } })
      )
    ).toBe(1);
  });

  it('returns the same missing result for inaccessible notes, revisions and restore', async () => {
    const note = await createNote('PRIVATE');
    const saved = await asUser(author, (notes) =>
      notes.update({ id: note.id, title: 'Updated fixture' })
    );
    const [rev] = await asUser(author, (notes) => notes.getNoteRevisions({ noteId: note.id }));
    for (const [id, revId] of [
      [note.id, rev!.id],
      ['missing-note', 'missing-revision'],
    ] as const) {
      await expect(asUser(admin, (n) => n.getById({ id }))).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(asUser(admin, (n) => n.getNoteRevisions({ noteId: id }))).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(asUser(admin, (n) => n.getRevision({ id: revId }))).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(
        asUser(admin, (n) => n.restoreRevision({ id: revId, expectedUpdatedAt: saved.updatedAt }))
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    expect(await asUser(author, (n) => n.getById({ id: note.id }))).toMatchObject({
      title: saved.title,
      updatedAt: saved.updatedAt,
    });
  });

  it('resolves stored link labels in the current note and the revision preview', async () => {
    const target = await createNote('TEAM');
    const source = await createNote('TEAM');
    const linked = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'noteLink', attrs: { id: target.id, title: target.title } }],
        },
      ],
    };
    await asUser(author, (n) => n.update({ id: source.id, contentJson: linked }));
    await asUser(author, (n) => n.update({ id: source.id, title: 'Working draft' }));
    await asUser(author, (n) => n.update({ id: target.id, title: 'Current label' }));
    const [snapshot] = await asUser(author, (n) => n.getNoteRevisions({ noteId: source.id }));
    const readLabels = () =>
      asUser(viewer, async (n) => [
        (await n.getById({ id: source.id })).contentJson,
        (await n.getRevision({ id: snapshot!.id })).contentJson,
      ]);
    const current = await readLabels();
    expect(current.map((document) => JSON.stringify(document))).toEqual([
      expect.stringContaining('Current label'),
      expect.stringContaining('Current label'),
    ]);
    await asUser(author, (n) => n.update({ id: target.id, visibility: 'PRIVATE' }));
    const privateLabels = await readLabels();
    for (const document of privateLabels) {
      expect(JSON.stringify(document)).not.toContain('Current label');
      expect(JSON.stringify(document)).not.toContain(target.title);
    }
  });

  it('filters retained shares, mentions and links when a note becomes private', async () => {
    const note = await createNote('PRIVATE');
    const team = await createNote('TEAM');
    await asUser(author, async (_n, _d, tx) => {
      await tx.noteShare.create({ data: { noteId: note.id, userId: viewer, permission: 'VIEW' } });
      await tx.noteMention.create({ data: { noteId: note.id, userId: viewer } });
      await tx.noteLink.create({ data: { fromNoteId: team.id, toNoteId: note.id } });
      await tx.noteLink.create({ data: { fromNoteId: note.id, toNoteId: team.id } });
    });
    await asUser(viewer, async (n) => {
      for (const rows of [
        await n.list(),
        await n.search({ query: 'Fixture' }),
        await n.notesMentioningMe(),
      ]) {
        expect(rows.map((r) => r.id)).not.toContain(note.id);
      }
      const linked = await n.getById({ id: team.id });
      expect(linked.linksFrom).toEqual([]);
      expect(linked.linksTo).toEqual([]);
    });
  });

  it('applies current note visibility to stored messages in the dashboard and assistant, including own activity', async () => {
    const note = await createNote('PRIVATE');
    const allowed = await createNote('TEAM');
    await asUser(author, async (_n, _d, tx) => {
      await tx.noteShare.create({ data: { noteId: note.id, userId: viewer, permission: 'VIEW' } });
      await tx.activity.create({
        data: {
          userId: viewer,
          type: 'note_shared',
          entityType: 'Note',
          entityId: note.id,
          message: 'Historical fixture title',
        },
      });
      await tx.activity.create({
        data: {
          userId: viewer,
          type: 'note_created',
          entityType: 'Note',
          entityId: allowed.id,
          message: 'Readable fixture title',
        },
      });
    });
    for (const id of [viewer, admin]) {
      const feed = await asUser(id, (_n, d) => d.getRecentActivity());
      expect(feed.map((r) => r.entityId)).not.toContain(note.id);
      expect(feed.map((r) => r.entityId)).toContain(allowed.id);
      const tools = buildInsightsTools(
        createAssistantHelpers({
          organizationId: org,
          userId: id,
          role: id === admin ? 'ADMIN' : 'EMPLOYEE',
          vertical: 'AGENCY',
          enabledModules: ['notes'],
        })
      );
      const activity = await tools.getRecentActivity.execute!(
        {},
        { toolCallId: 'activity', messages: [], context: {} }
      );
      expect(activity).not.toContainEqual(
        expect.objectContaining({ what: 'Historical fixture title' })
      );
      expect(activity).toContainEqual(expect.objectContaining({ what: 'Readable fixture title' }));
    }
  });
});
