// The normal seeded suite and the offline comparison both use the repository's
// server-side module aliases. Only the comparison injects synthetic tools/models.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
const mock = args.length === 1 && args[0] === '--mock';
if (!mock && (args.length > 1 || (args.length === 1 && !/^[1-9][0-9]*$/.test(args[0])))) {
  console.error('Usage: bun run assistant:eval [runsPerCase | --mock]');
  process.exitCode = 1;
} else {
  const argv = mock
    ? [
        resolve(dirname(require.resolve('vitest/package.json')), 'vitest.mjs'),
        'run',
        '--disableConsoleIntercept',
        'tests/assistant-benchmark.test.ts',
        'tests/assistant-eval.test.ts',
      ]
    : [
        require.resolve('tsx/cli'),
        '--tsconfig',
        resolve(__dirname, 'tsconfig.json'),
        resolve(__dirname, 'assistant-eval-seeded.ts'),
        ...args,
      ];
  const result = spawnSync(process.execPath, argv, {
    stdio: 'inherit',
    env: mock ? { ...process.env, ASSISTANT_EVAL_MOCK_REPORT: '1' } : process.env,
  });
  process.exitCode = result.status ?? 1;
}
