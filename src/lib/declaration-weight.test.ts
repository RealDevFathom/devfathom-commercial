// @vitest-environment node
/**
 * DEV-963: the full type check outgrew the standard 8 GB heap. Its largest single block was
 * the root of `googleapis`, about 900 declaration files and 170 MB of types for every Google
 * API, loaded for the two files that use Gmail; the root of `@vercel/sdk` added another 500
 * files for two API groups. Keep those declarations out of the type-checked program and
 * compare Gmail and the six standalone Vercel job operations against the runtime roots.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { SDKOptions } from '@vercel/sdk/lib/config.js';
import { HTTPClient } from '@vercel/sdk/lib/http.js';
import { describe, expect, it, vi } from 'vitest';
import { GoogleOAuth2, gmailClient } from '@/lib/email/google-gmail';
import { createVercelJobClient } from './platform/vercel-job-client';

const repoRoot = join(__dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === 'generated' || name === 'node_modules' ? [] : sourceFiles(path);
    }
    return /\.(?:[cm]?[jt]s|[jt]sx)$/.test(name) ? [path] : [];
  });
}

// Match package-root imports across lines, including dynamic imports with a Vite comment.
// Group paths also count when referenced in mocks or re-exports.
const heavyImports = [
  /\b(?:from|import|require)\s*(?:\(\s*)?(?:\/\*[\s\S]*?\*\/\s*)?['"`](?:googleapis|@vercel\/sdk)['"`]/g,
  /['"`]@vercel\/sdk\/(?:sdk\/[^'"`]+|(?:index|node)(?:\.js)?)['"`]/g,
];

function heavyImportLocations(): string[] {
  return ['src', 'tests', 'prisma', 'scripts'].flatMap((dir) =>
    sourceFiles(join(repoRoot, dir)).flatMap((path) => {
      const source = readFileSync(path, 'utf8');
      return heavyImports.flatMap((pattern) =>
        Array.from(source.matchAll(pattern), (match) => {
          const line = source.slice(0, match.index).split('\n').length;
          return `${path.slice(repoRoot.length + 1)}:${line}`;
        })
      );
    })
  );
}

/**
 * Loads a package root at run time only, with the shape the test reads from it. The specifier
 * is not a literal, so the type check never resolves it and adds none of its declarations back.
 */
async function loadRoot<Shape>(specifier: string): Promise<Shape> {
  return import(/* @vite-ignore */ specifier);
}

type JobClient = ReturnType<typeof createVercelJobClient>;

async function recordJobRequests(create: (options: SDKOptions) => JobClient) {
  const requests: { method: string; url: string; body: string; auth: string | null }[] = [];
  const failure = '{"error":{"code":"forbidden","message":"Synthetic refusal"}}';
  const httpClient = new HTTPClient({
    fetcher: async (input, init) => {
      const request = new Request(input, init);
      requests.push({
        method: request.method,
        url: request.url,
        body: await request.text(),
        auth: request.headers.get('authorization'),
      });
      return new Response(failure, {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const { projects, deployments } = create({
    serverURL: 'https://sdk.example.test',
    bearerToken: 'synthetic-token',
    httpClient,
  });
  // Each standalone operation must reject with the same SDK error as the group method.
  const rejected = (call: Promise<unknown>) =>
    expect(call).rejects.toMatchObject({ name: 'SDKError', statusCode: 403, body: failure });
  const teamId = 'team_example';
  const idOrName = 'prj_example';
  const name = 'synthetic-project';
  await rejected(projects.getProject({ teamId, idOrName: name }));
  await rejected(projects.createProject({ teamId, requestBody: { name, framework: 'nextjs' } }));
  await rejected(
    projects.createProjectEnv({
      teamId,
      idOrName,
      upsert: 'true',
      requestBody: {
        key: 'SYNTHETIC_LABEL',
        value: 'example',
        type: 'plain',
        target: ['production', 'preview'],
      },
    })
  );
  await rejected(
    projects.addProjectDomain({ teamId, idOrName, requestBody: { name: 'tenant.example.test' } })
  );
  await rejected(
    deployments.getDeployment({ teamId, idOrUrl: 'dpl_example', withGitRepoInfo: 'true' })
  );
  await rejected(
    deployments.createDeployment({
      teamId,
      skipAutoDetectionConfirmation: '1',
      requestBody: {
        name,
        project: idOrName,
        target: 'production',
        gitSource: { type: 'github', org: 'example', repo: 'synthetic', ref: 'main' },
      },
    })
  );
  return requests;
}

describe('type-check weight of package roots (DEV-963)', () => {
  it('imports no Google or Vercel package root or Vercel SDK group', () => {
    expect(heavyImportLocations()).toEqual([]);
  });

  it('builds the same Google OAuth2 and Gmail clients as the googleapis root', async () => {
    const root = await loadRoot<{
      google: { auth: { OAuth2: typeof GoogleOAuth2 } };
      gmail_v1: { Gmail: abstract new (...args: never[]) => object };
    }>('googleapis');
    expect(GoogleOAuth2).toBe(root.google.auth.OAuth2);

    const auth = new GoogleOAuth2('client-id', 'client-secret', 'https://example.test/callback');
    const client = gmailClient(auth);
    expect(client).toBeInstanceOf(root.gmail_v1.Gmail);
    expect(client.context._options.auth).toBe(auth);
    expect(typeof client.users.messages.list).toBe('function');
  }, 30_000);

  it('matches all six Vercel requests and SDK failures', async ({ onTestFinished }) => {
    vi.stubGlobal('fetch', () => {
      throw new Error('The SDK must use the injected HTTP client');
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const root = await loadRoot<{ Vercel: new (options: SDKOptions) => JobClient }>('@vercel/sdk');
    const reference = await recordJobRequests((options) => new root.Vercel(options));
    expect(reference).toHaveLength(6);
    for (const request of reference) expect(request.auth).toBe('Bearer synthetic-token');
    expect(await recordJobRequests(createVercelJobClient)).toEqual(reference);
  }, 30_000);
});
