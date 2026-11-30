// Run the server-side evaluators with the same server-only alias as other repository CLIs.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const result = spawnSync(
  process.execPath,
  [
    require.resolve('tsx/cli'),
    '--tsconfig',
    resolve(__dirname, 'tsconfig.json'),
    resolve(__dirname, 'assistant-eval-seeded.ts'),
    ...process.argv.slice(2),
  ],
  { stdio: 'inherit' }
);
process.exitCode = result.status ?? 1;
