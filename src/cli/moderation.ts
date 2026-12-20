/**
 * Operator actions on reports and accounts, for LOCAL (released in SUAS-specs 0.18.0, R22.14;
 * src/moderation/operator.ts).
 * Early-access STAGING runs the same actions through the migrate Lambda
 * (docs/runbooks/early-access-operations.md §8).
 *
 * Usage (`--operator` names who runs it, and is required):
 *   npm run moderation -- --operator <name> list [limit]
 *   npm run moderation -- --operator <name> show <report_id>
 *   npm run moderation -- --operator <name> dismiss <report_id>
 *   npm run moderation -- --operator <name> suspend <user_id>
 *   npm run moderation -- --operator <name> unsuspend <user_id>
 */

import { loadConfig } from '../config/index.js';
import { createPool } from '../db/index.js';
import {
  isModerationAction,
  runModerationAction,
  type ModerationArguments,
} from '../moderation/index.js';

const COMMANDS: readonly string[] = ['list', 'show', 'dismiss', 'suspend', 'unsuspend'];

/** The one positional argument, named as the Lambda payload names it. */
function argumentsFor(command: string, value: string | undefined): ModerationArguments {
  if (command === 'list') return value === undefined ? {} : { limit: value };
  if (command === 'show' || command === 'dismiss') return { report_id: value };
  return { user_id: value };
}

/** `--operator <name>` anywhere on the line; the rest are the command and its argument. */
function parseLine(argv: readonly string[]) {
  const rest = [...argv];
  const flag = rest.indexOf('--operator');
  const operator = flag === -1 ? undefined : rest[flag + 1];
  if (flag !== -1) rest.splice(flag, 2);
  return { operator, command: rest[0], value: rest[1] };
}

async function main(): Promise<void> {
  const { operator, command, value } = parseLine(process.argv.slice(2));
  const action = `moderation-${command ?? ''}`;
  if (command === undefined || !COMMANDS.includes(command) || !isModerationAction(action)) {
    throw new Error(`Expected one of ${COMMANDS.join(', ')}.`);
  }
  const config = loadConfig(process.env);
  const pool = createPool(config);
  try {
    const result = await runModerationAction(pool, action, {
      ...argumentsFor(command, value),
      operator,
    });
    console.log(JSON.stringify({ action, environment: config.environment, ...result }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
