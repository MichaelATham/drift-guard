#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Node's built-in fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY is set at startup.
// If a proxy is configured and the flag is not, restart once with it so registry and
// spec lookups work behind corporate proxies.
const env = process.env;
const hasProxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
if (hasProxy && !env.NODE_USE_ENV_PROXY && !env.DRIFT_NO_REEXEC) {
  const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...env, NODE_USE_ENV_PROXY: '1', NODE_NO_WARNINGS: '1', DRIFT_NO_REEXEC: '1' },
  });
  process.exit(res.status ?? 1);
}

const { main } = await import('../src/cli.js');
main(process.argv.slice(2)).then(
  (code) => process.exit(code ?? 0),
  (err) => {
    console.error(`drift: ${err?.stack && env.DRIFT_DEBUG ? err.stack : err?.message ?? err}`);
    process.exit(2);
  },
);
