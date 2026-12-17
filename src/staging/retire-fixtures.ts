/**
 * Retire the STAGING synthetic fixtures (R21.5, SUAS-specs 0.14.0): early-access STAGING launches
 * with an empty resource directory and no fixture accounts. The migrate Lambda runs it, as it runs
 * the seed. One transaction; a second run finds nothing left and writes nothing.
 */

import type { Pool } from 'pg';
import type { SuasConfig } from '../config/index.js';
import { parseStagingFixtureRegistry, type StagingFixturePrincipal } from '../config/schema.js';
import { assertExpectedSchemaVersion, withTransaction, type Queryable } from '../db/index.js';
import { appendAuditEvent } from '../events/index.js';
import { deleteAccount, type AccountDeletionRecord } from '../privacy/index.js';
import { PUBLISHER_EMAIL, STAGING_FIXTURE_SOURCE_LINK } from './fixture-seed.js';

const ACTOR_ID = 'retire_staging_fixtures';

const PRINCIPAL_DELETION: AccountDeletionRecord = {
  actorType: 'SYSTEM',
  actorId: ACTOR_ID,
  payload: { fulfillment: 'RETIRE_STAGING_FIXTURES', automatic_event_purge: false },
};

/** A refusal: nothing was written. The message names the rule, never an id or address. */
class StagingFixtureRetireRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StagingFixtureRetireRefusedError';
  }
}

export interface RetireStagingFixturesResult {
  readonly resources_retired: number;
  readonly principals_retired: number;
}

/**
 * Unpublish and delete every Resource the seed published. The seed keys them on its reserved,
 * non-resolving source link, so no other Resource can match.
 */
async function retireFixtureResources(tx: Queryable): Promise<number> {
  const drafts = await tx.query<{ tenant_id: string; draft_id: string; resource_id: string }>(
    `SELECT tenant_id::text, resource_draft_id::text AS draft_id,
            published_resource_id::text AS resource_id
       FROM resource_drafts
      WHERE source_url = $1 AND status = 'PUBLISHED'
      FOR UPDATE`,
    [STAGING_FIXTURE_SOURCE_LINK],
  );
  for (const draft of drafts.rows) {
    // The draft keeps its review record as REJECTED; its PUBLISHED CHECK needs the link gone first.
    await tx.query(
      `UPDATE resource_drafts SET status = 'REJECTED', published_resource_id = NULL,
              updated_at = now()
        WHERE tenant_id = $1 AND resource_draft_id = $2`,
      [draft.tenant_id, draft.draft_id],
    );
    await tx.query('DELETE FROM resources WHERE tenant_id = $1 AND resource_id = $2', [
      draft.tenant_id,
      draft.resource_id,
    ]);
    await appendAuditEvent(tx, {
      eventType: 'STAGING_FIXTURE_RETIRED',
      action: 'RETIRE',
      targetType: 'Resource',
      targetId: draft.resource_id,
      aggregateType: 'Resource',
      aggregateId: draft.resource_id,
      tenantId: draft.tenant_id,
      actorType: 'SYSTEM',
      actorId: ACTOR_ID,
      payload: { resource_draft_id: draft.draft_id },
    });
  }
  return drafts.rows.length;
}

/** Soft-delete the registry's principals and the seed's publisher with the account scrub. */
async function retireFixturePrincipals(
  tx: Queryable,
  registry: readonly StagingFixturePrincipal[],
): Promise<number> {
  const publishers = await tx.query<{ tenant_id: string; user_id: string }>(
    `SELECT tenant_id::text, user_id::text FROM users
      WHERE deleted_at IS NULL AND lower(email) = lower($1)`,
    [PUBLISHER_EMAIL],
  );
  const principals = [
    ...registry,
    ...publishers.rows.map((row) => ({ tenantId: row.tenant_id, userId: row.user_id })),
  ];
  let retired = 0;
  for (const principal of principals) {
    if (await deleteAccount(tx, principal, PRINCIPAL_DELETION)) retired += 1;
  }
  return retired;
}

/**
 * The registry to retire: the invoke payload's `fixture_registry` when given, since early-access
 * STAGING no longer passes SUAS_STAGING_FIXTURE_REGISTRY to its functions; else the config's.
 * Same format and checks as the variable: `tenant-id:user-id` pairs, ids only.
 */
function registryToRetire(
  config: SuasConfig,
  fixtureRegistry: unknown,
): readonly StagingFixturePrincipal[] {
  if (fixtureRegistry === undefined) return config.stagingFixturePrincipals;
  if (typeof fixtureRegistry !== 'string') {
    throw new StagingFixtureRetireRefusedError(
      '`fixture_registry` must be a string of tenant-id:user-id pairs.',
    );
  }
  const parsed = parseStagingFixtureRegistry(fixtureRegistry);
  if (parsed.issue !== undefined) {
    throw new StagingFixtureRetireRefusedError(
      parsed.issue.replace('SUAS_STAGING_FIXTURE_REGISTRY', '`fixture_registry`'),
    );
  }
  return parsed.principals;
}

/** Refuse outside STAGING, on a bad registry or on a schema this build cannot operate; then retire. */
export async function retireStagingFixtures(
  pool: Pool,
  config: SuasConfig,
  fixtureRegistry?: unknown,
): Promise<RetireStagingFixturesResult> {
  if (config.environment !== 'STAGING') {
    throw new StagingFixtureRetireRefusedError(
      `retire-staging-fixtures runs in STAGING only, not ${config.environment}.`,
    );
  }
  const registry = registryToRetire(config, fixtureRegistry);
  // ENVIRONMENT.md §9: refuse a schema this build cannot operate against.
  await assertExpectedSchemaVersion(pool);

  return withTransaction(pool, async (tx) => ({
    resources_retired: await retireFixtureResources(tx),
    principals_retired: await retireFixturePrincipals(tx, registry),
  }));
}
