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
 *
 * `{"action": "moderation-list" | "moderation-show" | "moderation-dismiss" | "moderation-suspend" |
 * "moderation-unsuspend", ...}` are the operator's report and suspend actions (R22.14, released in
 * SUAS-specs 0.18.0; src/moderation/operator.ts): `limit` for list, `report_id` for show and
 * dismiss, `user_id` for suspend and unsuspend, and always `operator`, the self-declared name
 * recorded as the actor. Each is audited and is safe to repeat.
 *
 * `{"action": "evidence-needed-by-counts", "operator", "tenant_id", "window_start", "window_end"}`
 * returns the F1 live evidence counts (R22.16, released in SUAS-specs 0.20.0;
 * src/evidence/needed-by-counts.ts): whole-window totals for one tenant, counts only, one Audit
 * Event per run.
 *
 * R21.9(b) (SUAS-specs 0.14.0): with SUAS_APP_DATABASE_SECRET_ID set, each migrate run then ensures
 * the `suas_app` role the API and job worker connect as, with that secret's password.
 */

import type { Pool } from 'pg';
import { loadConfig, type ConfigSource } from '../config/index.js';
import { APP_DATABASE_ROLE, ensureAppRole } from '../db/app-role.js';
import { createPool } from '../db/index.js';
import { runMigrations } from '../db/migrator.js';
import {
  countNeededByEvidence,
  EVIDENCE_ACTIONS,
  isEvidenceAction,
  type EvidenceAction,
  type NeededByEvidenceCounts,
} from '../evidence/index.js';
import {
  isModerationAction,
  MODERATION_ACTIONS,
  runModerationAction,
} from '../moderation/index.js';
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
import { readDatabaseCredentials, runtimeConfigSource } from './runtime-secrets.js';

export interface MigrateLambdaEvent {
  /** `migrate` (the default) or one of the STAGING actions in `ACTIONS`. */
  readonly action?: string;
  /** Seed only: `[{ "user_id": "<registry user id>", "email": "<synthetic address>" }]`. */
  readonly fixtures?: unknown;
  /** Retire only: `"<tenant-id>:<user-id>,..."`, in place of SUAS_STAGING_FIXTURE_REGISTRY. */
  readonly fixture_registry?: unknown;
  /** moderation-show and moderation-dismiss: the report. */
  readonly report_id?: unknown;
  /** moderation-suspend and moderation-unsuspend: the account. */
  readonly user_id?: unknown;
  /** moderation-list: how many open reports, 1 to 200 (default 50). */
  readonly limit?: unknown;
  /** Every moderation and evidence action: who runs it, self-declared (1 to 64 letters, digits, `.`, `_`, `-`). */
  readonly operator?: unknown;
  /** evidence-needed-by-counts: the tenant counted. */
  readonly tenant_id?: unknown;
  /** evidence-needed-by-counts: the window, ISO 8601 UTC; start before end, end not in the future. */
  readonly window_start?: unknown;
  readonly window_end?: unknown;
}

export interface MigrateLambdaResult {
  readonly mode: 'apply';
  readonly environment: string;
  readonly schema_version: number | null;
  readonly expected_schema_version: number;
  readonly applied_now: unknown;
  readonly spec_stack_drift: boolean;
  /** The least-privilege role this run ensured, or null when no app secret is configured. */
  readonly app_role: string | null;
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

export interface EvidenceLambdaResult extends NeededByEvidenceCounts {
  readonly action: EvidenceAction;
  readonly environment: string;
}

export interface ModerationLambdaResult extends Record<string, unknown> {
  readonly action: (typeof MODERATION_ACTIONS)[number];
  readonly environment: string;
}

const ACTIONS = [
  'migrate',
  'seed-staging-fixtures',
  'publish-check-in-questionnaire',
  'retire-staging-fixtures',
  ...MODERATION_ACTIONS,
  ...EVIDENCE_ACTIONS,
] as const;

/** Ensures the app role from its secret, read with the shared client; it must hold that login. */
async function ensureAppRoleFromSecret(pool: Pool, source: ConfigSource): Promise<string | null> {
  const secretId = source.SUAS_APP_DATABASE_SECRET_ID;
  if (secretId === undefined || secretId === '') return null;
  const login = await readDatabaseCredentials('SUAS_APP_DATABASE_SECRET_ID', secretId);
  if (login.username !== APP_DATABASE_ROLE) {
    throw new Error(`SUAS_APP_DATABASE_SECRET_ID must hold the ${APP_DATABASE_ROLE} login.`);
  }
  await ensureAppRole(pool, login);
  return APP_DATABASE_ROLE;
}

export async function handler(
  event: MigrateLambdaEvent = {},
): Promise<
  | MigrateLambdaResult
  | SeedLambdaResult
  | QuestionnaireLambdaResult
  | RetireLambdaResult
  | ModerationLambdaResult
  | EvidenceLambdaResult
> {
  const action = event.action ?? 'migrate';
  if (!(ACTIONS as readonly string[]).includes(action)) {
    throw new Error(`Unknown action. Use ${ACTIONS.map((a) => `"${a}"`).join(', ')}.`);
  }
  const source = await runtimeConfigSource(process.env);
  const config = loadConfig(source);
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
    if (isModerationAction(action)) {
      const result = await runModerationAction(pool, action, event);
      return { ...result, action, environment: config.environment };
    }
    if (isEvidenceAction(action)) {
      const counts = await countNeededByEvidence(pool, event);
      return { action, environment: config.environment, ...counts };
    }
    if (action === 'retire-staging-fixtures') {
      const retired = await retireStagingFixtures(pool, config, event.fixture_registry);
      return { action, environment: config.environment, ...retired };
    }
    const result = await runMigrations(pool, {
      mode: 'apply',
      provenance: { specVersion: SPEC_VERSION, releaseManifest: RELEASE_MANIFEST },
    });
    const appRole = await ensureAppRoleFromSecret(pool, source);
    return {
      mode: 'apply',
      environment: config.environment,
      schema_version: result.schemaVersion,
      expected_schema_version: result.expectedSchemaVersion,
      applied_now: result.appliedNow,
      spec_stack_drift: result.specStackDrift,
      app_role: appRole,
    };
  } finally {
    await pool.end();
  }
}
