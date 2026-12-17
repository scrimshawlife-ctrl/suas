/**
 * Process entrypoint.
 *
 * SUAS-specs ENVIRONMENT.md §5: startup validation runs before serving traffic and
 * fails closed. A configuration or schema-state failure exits non-zero with the
 * violated invariants and never degrades into a partially-started process.
 */

import { startApp } from './app.js';
import { runtimeConfigSource } from './aws/runtime-secrets.js';
import { installShutdown } from './cli/shutdown.js';

async function main(): Promise<void> {
  // R21.9 (SUAS-specs 0.14.0): on AWS the secrets come from Secrets Manager before config loads.
  const app = await startApp({ env: await runtimeConfigSource(process.env) });
  installShutdown(() => app.close(), {
    onSignal: (signal) => app.server.log.info({ signal }, 'shutting down'),
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
