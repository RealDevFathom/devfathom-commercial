import type { Prisma } from '@/generated/prisma/client';
import { ALL_VERTICALS, isRestaurantVertical } from '@/lib/vertical-catalog';
import { isBranchOwner } from '@/lib/pharmacy/branch-admission';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

// A TEAM grant covers the whole organization. Branch staff need an explicit
// share unless their live role carries organization-wide authority.
export async function noteAccess(
  db: ScopedDb,
  organizationId: string,
  userId: string,
  vertical: string | null | undefined,
  canConfigureRestaurant: () => Promise<boolean>
) {
  let teamWide: boolean;
  if (vertical === 'PHARMACY') {
    teamWide = await isBranchOwner(db, { organizationId, actorId: userId });
  } else if (isRestaurantVertical(vertical)) {
    teamWide = await canConfigureRestaurant();
  } else {
    teamWide = ALL_VERTICALS.some((known) => known === vertical);
  }
  const where: Prisma.NoteWhereInput = {
    OR: [
      { authorId: userId },
      ...(teamWide ? [{ visibility: 'TEAM' as const }] : []),
      {
        visibility: teamWide ? 'SHARED' : { in: ['SHARED', 'TEAM'] },
        shares: { some: { userId } },
      },
    ],
  };
  return { teamWide, where };
}

export function canEditNote(
  note: {
    authorId: string;
    visibility: string;
    shares: Array<{ userId: string; permission: string }>;
  },
  userId: string,
  teamWide: boolean
): boolean {
  if (note.authorId === userId) return true;
  if (note.visibility === 'TEAM' && teamWide) return true; // team notes are collaboratively editable
  if (note.visibility === 'SHARED' || note.visibility === 'TEAM') {
    return note.shares.some((s) => s.userId === userId && s.permission === 'EDIT');
  }
  return false;
}

export type NoteLinks = { projectId: string | null; clientId: string | null };

// Sharing a note cannot confer project membership or a Clients licence.
// Resolve links in batches so even a long list performs at most two reads.
export async function visibleNoteLinks<T extends NoteLinks>(
  db: Prisma.TransactionClient,
  rows: T[],
  options: { userId: string; admin: boolean; projectsEnabled: boolean; clientsEnabled: boolean }
) {
  const projectIds = rows.flatMap((row) => (row.projectId ? [row.projectId] : []));
  const clientIds = rows.flatMap((row) => (row.clientId ? [row.clientId] : []));
  const select = { id: true, name: true } as const;
  const [projects, clients] = await Promise.all([
    projectIds.length && options.projectsEnabled
      ? db.project.findMany({
          where: {
            id: { in: projectIds },
            ...(!options.admin && { members: { some: { userId: options.userId } } }),
          },
          select,
        })
      : [],
    clientIds.length && options.clientsEnabled
      ? db.client.findMany({ where: { id: { in: clientIds } }, select })
      : [],
  ]);
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const clientsById = new Map(clients.map((c) => [c.id, c]));
  return rows.map((row) => {
    const project = (row.projectId && projectsById.get(row.projectId)) || null;
    const client = (row.clientId && clientsById.get(row.clientId)) || null;
    return {
      ...row,
      project,
      client,
      projectId: project?.id ?? null,
      clientId: client?.id ?? null,
    };
  });
}
