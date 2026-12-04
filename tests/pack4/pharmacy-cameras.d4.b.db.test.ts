// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Source-only checks for paths where using populated fixtures would exercise a suspected defect.
const source = readFileSync(
  new URL('../../src/server/routers/pharmacy-cameras.ts', import.meta.url),
  'utf8'
);
const procedures = new Map(
  [...source.matchAll(/^  (\w+): ((?:camera|live)Procedure[\s\S]*?)(?=^  \w+: |^\}\);)/gm)].map(
    ([, name, body]) => [name, body]
  )
);

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  'D4 camera refusal contracts (source review)',
  () => {
    // Audit the error mapping in source, never compare the two disclosures against populated fixtures.
    it.fails(
      'configured direct-branch lookup maps absent and unassigned targets to one refusal',
      () => {
        // branch() reports a missing branch differently from liveBranch() denying an assignment.
        const existence = source.match(/async function branch\([\s\S]*?message: '([^']+)'/)?.[1];
        const assignment = source.match(
          /async function liveBranch\([\s\S]*?message: '([^']+)'/
        )?.[1];
        expect({ code: 'FORBIDDEN', message: existence }).toEqual({
          code: 'FORBIDDEN',
          message: assignment,
        });
      }
    );

    it.fails('configured camera lookup maps absent and unassigned targets to one refusal', () => {
      // camera() reports NOT_FOUND before the assignment guard can apply its FORBIDDEN.
      const existence = source.match(
        /async function camera\([\s\S]*?if \(!row\) throw new TRPCError\(\{ code: '([^']+)'/
      )?.[1];
      const assignment = source.match(
        /async function liveBranch\([\s\S]*?throw new TRPCError\(\{ code: '([^']+)'/
      )?.[1];
      expect(existence).toBe(assignment);
    });

    for (const key of [
      'workspace',
      'testConnection',
      'setRetention',
      'capturePending',
      'revokeViewerGrant',
    ] as const) {
      // These resolvers lack an assignment predicate. Never execute the suspected out-of-branch path.
      it.fails(`${key}: production resolver enforces branch assignment`, () => {
        expect(procedures.get(key)).toMatch(
          /pharmacyBranchAssignment|liveBranch\(|configuredModeGuard\(|hasPharmacyCameraBranchAccess\(/
        );
      });
    }

    for (const key of [
      'enrollGateway',
      'register',
      'configure',
      'issueViewerGrant',
      'evidence',
    ] as const) {
      // The branch check for these resolvers runs only in MediaMTX mode, not the simulator.
      it.fails(`${key}: assignment enforcement also applies to simulator mode`, () => {
        const body = procedures.get(key) ?? '';
        const commonBody = body.replace(/if \(mode === 'mediamtx'\) \{[\s\S]*?\n      \}/, '');
        expect(commonBody).toMatch(/await (?:liveBranch|hasPharmacyCameraBranchAccess)\(/);
      });
    }

    for (const key of ['testConnection', 'setRetention', 'capturePending'] as const) {
      // No central refusal metadata or early support check. Do not run with a valid target as support.
      it.fails(`${key}: production refuses support before resolving any target`, () => {
        expect(procedures.get(key)).toMatch(/^liveProcedure|\.meta\(refuseSupportSession\)/);
      });
    }
  }
);
