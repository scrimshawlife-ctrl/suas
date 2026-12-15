/**
 * AWS Lambda entry that applies database migrations (V1_PROJECT_PLAN.md §4.1 Migrations).
 *
 * A human invokes it after a deploy; nothing runs it automatically. It is the
 * `migrate apply` command: the same `runMigrations` the CLI uses, in `apply` mode,
 * ignoring SUAS_MIGRATIONS_MODE. It must be configured with a DATABASE_URL that reaches
 * the database directly, not through RDS Proxy, because the migrator holds a session
 * advisory lock. Any failure throws so the invocation errors. The result carries
 * versions only, never connection details.
 *
 * `{"action": "seed-staging-fixtures", "fixtures": [...]}` runs the STAGING fixture seed
 * instead (R11.5, src/staging/fixture-seed.ts). The database is in isolated subnets, and
 * this is the operator's one way into it.
 *
 * `{"action": "publish-check-in-questionnaire"}` publishes the released `qv-001` on STAGING
 * (src/staging/check-in-questionnaire.ts), which has no administrator to publish it.
 *
 * `{"action": "retire-staging-fixtures", "fixture_registry": "..."}` removes those fixtures again
 * (R21.5, SUAS-specs 0.14.0; src/staging/retire-fixtures.ts) before early access.
 */

import { loadConfig } from '../config/index.js';
import { createPool } from '../db/index.js';
import { runMigrations } from '../db/migrator.js';
import { RELEASE_MANIFEST, SPEC_VERSION } from '../release/pins.js';
import {
  publishStagingCheckInQuestionnaire,
  type CheckInQuestionnaireResult,
} from '../staging/check-in-questionnaire.js';
import { seedStagingFixtures, type StagingFixtureSeedResult } from '../staging/fixture-seed.js';
import {
  retireStagingFixtures,
  type RetireStagingFixturesResult,
} from '../staging/retire-fixtures.js';

export interface MigrateLambdaEvent {
  /** `migrate` (the default) or one of the STAGING actions in `ACTIONS`. */
  readonly action?: string;
  /** Seed only: `[{ "user_id": "<registry user id>", "email": "<synthetic address>" }]`. */
  readonly fixtures?: unknown;
  /** Retire only: `"<tenant-id>:<user-id>,..."`, in place of SUAS_STAGING_FIXTURE_REGISTRY. */
  readonly fixture_registry?: unknown;
}

export interface MigrateLambdaResult {
  readonly mode: 'apply';
  readonly environment: string;
  readonly schema_version: number | null;
  readonly expected_schema_version: number;
  readonly applied_now: unknown;
  readonly spec_stack_drift: boolean;
}

export interface SeedLambdaResult extends StagingFixtureSeedResult {
  readonly action: 'seed-staging-fixtures';
  readonly environment: string;
}

export interface QuestionnaireLambdaResult extends CheckInQuestionnaireResult {
  readonly action: 'publish-check-in-questionnaire';
  readonly environment: string;
}

export interface RetireLambdaResult extends RetireStagingFixturesResult {
  readonly action: 'retire-staging-fixtures';
  readonly environment: string;
}

const ACTIONS = [
  'migrate',
  'seed-staging-fixtures',
  'publish-check-in-questionnaire',
  'retire-staging-fixtures',
] as const;

export async function handler(
  event: MigrateLambdaEvent = {},
): Promise<
  MigrateLambdaResult | SeedLambdaResult | QuestionnaireLambdaResult | RetireLambdaResult
> {
  const action = event.action ?? 'migrate';
  if (!(ACTIONS as readonly string[]).includes(action)) {
    throw new Error(`Unknown action. Use ${ACTIONS.map((a) => `"${a}"`).join(', ')}.`);
  }
  const config = loadConfig(process.env);
  const pool = createPool(config);
  try {
    if (action === 'seed-staging-fixtures') {
      const seeded = await seedStagingFixtures(pool, config, event.fixtures);
      return { action, environment: config.environment, ...seeded };
    }
    if (action === 'publish-check-in-questionnaire') {
      const published = await publishStagingCheckInQuestionnaire(pool, config);
      return { action, environment: config.environment, ...published };
    }
    if (action === 'retire-staging-fixtures') {
      const retired = await retireStagingFixtures(pool, config, event.fixture_registry);
      return { action, environment: config.environment, ...retired };
    }
    const result = await runMigrations(pool, {
      mode: 'apply',
      provenance: { specVersion: SPEC_VERSION, releaseManifest: RELEASE_MANIFEST },
    });
    return {
      mode: 'apply',
      environment: config.environment,
      schema_version: result.schemaVersion,
      expected_schema_version: result.expectedSchemaVersion,
      applied_now: result.appliedNow,
      spec_stack_drift: result.specStackDrift,
    };
  } finally {
    await pool.end();
  }
}
