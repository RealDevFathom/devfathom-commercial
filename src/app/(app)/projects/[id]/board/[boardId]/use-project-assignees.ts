'use client';

import { trpc } from '@/lib/trpc';

// The directory query respects employment status and visibility. The board
// narrows that list to members the server accepts for this project.
export function useProjectAssignees(members: { userId: string }[] | undefined) {
  const { data: directory } = trpc.projects.memberOptions.useQuery();
  const memberIds = new Set(members?.map((member) => member.userId));
  return directory?.filter((person) => memberIds.has(person.id));
}
