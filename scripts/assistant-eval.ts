import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { benchmarkBound, requireAffordableComparison } from './assistant-benchmark-budget';

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--preflight') {
  console.log(JSON.stringify(benchmarkBound()));
} else if (args.length === 1 && args[0] === '--mock') {
  const result = spawnSync(
    process.execPath,
    [
      resolve(dirname(require.resolve('vitest/package.json')), 'vitest.mjs'),
      'run',
      '--disableConsoleIntercept',
      '--maxWorkers=1',
      '--no-cache',
      'tests/assistant-benchmark.test.ts',
      'tests/assistant-eval.test.ts',
      'tests/assistant-benchmark-budget.test.ts',
    ],
    { stdio: 'inherit', env: { ...process.env, ASSISTANT_EVAL_MOCK_REPORT: '1' } }
  );
  process.exitCode = result.status ?? 1;
} else if (args.length === 0 || (args.length === 1 && args[0] === '--live')) {
  try {
    requireAffordableComparison();
    throw new Error(
      'Live benchmark transport and verified billing project must be provisioned explicitly'
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Live comparison unavailable');
    process.exitCode = 1;
  }
} else {
  console.error('Usage: bun run assistant:eval [--preflight | --mock | --live]');
  process.exitCode = 1;
}
