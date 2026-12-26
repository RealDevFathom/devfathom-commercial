/** @vitest-environment node */
import { expect, it } from 'vitest';
import {
  assistantEntry,
  ASSISTANT_SUGGESTION_CONDITIONS,
} from '@/components/assistant/assistant-suggestions';
import { buildAssistantTools } from '@/lib/ai/tools';
import { ALL_VERTICALS, packagesForVertical } from '@/lib/vertical-catalog';
import { MODULE_CATALOG } from '@/lib/module-catalog';
import type { Session } from 'next-auth';

it.each(ALL_VERTICALS)(
  'offers only executable starters for %s packages and partial grants',
  (vertical) => {
    const organizationId = 'starter-test';
    const grants = [
      ...packagesForVertical(vertical).map((pkg) => pkg.moduleKeys),
      ['projects'],
      ['notes'],
      ['meetings'],
      ['projects', 'meetings'],
      ['projects', 'notes'],
      [],
      MODULE_CATALOG.filter((m) => !m.vertical || m.vertical === vertical).map((m) => m.key),
    ];
    const checked = new Set<string>();
    for (const role of ['ADMIN', 'HR', 'EMPLOYEE'] as const) {
      const user = {
        id: 'member-' + role,
        role,
        organizationId,
        status: 'ACTIVE',
      } as Session['user'];
      for (const modules of grants) {
        const enabledModules = [...modules];
        const entry = assistantEntry(
          {
            organizationId,
            vertical,
            enabledModules,
            modules: [],
            limits: {},
            activeSeats: 1,
            seatLimit: 5,
          },
          user,
          'authenticated',
          ['reports:operational']
        );
        expect(entry.canChat).toBe(true);
        for (const hint of entry.suggestions) {
          const condition = ASSISTANT_SUGGESTION_CONDITIONS.find((item) => item.text === hint)!;
          const tools = buildAssistantTools(
            { organizationId, vertical, userId: user.id, role, enabledModules },
            { hint }
          );
          expect(tools, hint).toHaveProperty(condition.tool);
          checked.add(condition.tool);
        }
      }
    }
    expect(checked).toContain('listMeetings');
    expect(checked).toContain('searchNotes');
  }
);
