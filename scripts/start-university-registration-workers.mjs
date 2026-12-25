/** Two loopback workers for the HTTP registration rehearsal only.
 * The API requires no static assets. Use start-standalone for browser checks.
 */
import cluster from 'node:cluster';

const target = new URL(process.env.DATABASE_URL);
if (
  !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
  !/^\/[a-zA-Z0-9_]+_test$/.test(target.pathname) ||
  ['host', 'hostaddr', 'port', 'database', 'dbname', 'service'].some((key) =>
    target.searchParams.has(key)
  )
)
  throw new Error('Use a local disposable _test database and its restricted application role.');

if (cluster.isPrimary) {
  const workers = Array.from({ length: 2 }, () =>
    cluster.fork({
      HOSTNAME: '127.0.0.1',
      PORT: process.env.PORT || '3100',
      NODE_ENV: 'production',
      TRUSTED_PROXY_CIDRS: '127.0.0.1/32',
    })
  );
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    for (const worker of workers) if (!worker.isDead()) worker.kill();
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  cluster.on('exit', () => {
    if (!stopping) {
      process.exitCode = 1;
      stop();
    }
  });
} else {
  await import('../.next/standalone/server.js');
}
