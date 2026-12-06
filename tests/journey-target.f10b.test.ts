// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

it.each(['contest', 'latest', 'e2east', 'pharmacy_e2e_f10_aaaaaaaaaaaaaaaaaaaaaaaa'])(
  'refuses maintenance database %s before connecting',
  (name) => {
    const result = spawnSync(process.execPath, ['scripts/journey-database.f10b.mjs', 'reap'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PHARMACY_E2E: '1',
        STAGING_DEMO_SEED: '0',
        PLAYWRIGHT_BASE_URL: '',
        MIGRATION_DATABASE_URL: 'postgresql://owner@127.0.0.1:55699/' + name,
        PHARMACY_E2E_DATABASE_URL: 'postgresql://runtime@127.0.0.1:55699/' + name,
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('must name a separate loopback test/e2e maintenance database');
  }
);
