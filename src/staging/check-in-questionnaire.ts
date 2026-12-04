/**
 * Publish the released Check-In questionnaire on synthetic STAGING.
 *
 * `qv-001` is released content (SUAS-specs CHECKINS.md §2, SIGNAL_SCORING.md B1; D-011
 * decided), but only the local seeds published it, so on STAGING every Check-In start
 * answered 422 "No published questionnaire version exists" (CHECKINS.md §5). STAGING has
 * no SUAS administrator, so the migrate Lambda is the operator's one way to publish it.
 * The publisher is the synthetic fixture publisher that already owns the fixture
 * Resources. It needs no fixture addresses, and a second run changes nothing.
 */

import type { Pool } from 'pg';
import type { SuasConfig } from '../config/index.js';
import { assertExpectedSchemaVersion, withTransaction } from '../db/index.js';
import { currentPublishedVersion } from '../signals/check-ins.js';
import { ensurePublishedQv001 } from '../signals/qv-001-publish.js';
import { QV_001_VERSION } from '../signals/sv-001.js';
import { assertSyntheticEnvironment } from '../testing/fixture-boundary.js';
import { ensurePublisher, StagingFixtureSeedRefusedError } from './fixture-seed.js';

export interface CheckInQuestionnaireResult {
  readonly questionnaire_version: string;
  /** False when `qv-001` was already the published version. */
  readonly published_now: boolean;
}

/** Refuse unless STAGING with a fixture registry and the current schema; then publish `qv-001`. */
export async function publishStagingCheckInQuestionnaire(
  pool: Pool,
  config: SuasConfig,
): Promise<CheckInQuestionnaireResult> {
  if (config.environment !== 'STAGING') {
    throw new StagingFixtureSeedRefusedError(
      `publish-check-in-questionnaire runs in STAGING only, not ${config.environment}.`,
    );
  }
  assertSyntheticEnvironment(config);
  const owner = config.stagingFixturePrincipals[0];
  if (owner === undefined) {
    throw new StagingFixtureSeedRefusedError(
      'SUAS_STAGING_FIXTURE_REGISTRY is empty: there is no fixture tenant to publish under.',
    );
  }
  // ENVIRONMENT.md §9: refuse a schema this build cannot operate against.
  await assertExpectedSchemaVersion(pool);

  const before = await currentPublishedVersion(pool);
  if (before?.questionnaireVersion === QV_001_VERSION) {
    return { questionnaire_version: QV_001_VERSION, published_now: false };
  }
  const publisher = await withTransaction(pool, (tx) => ensurePublisher(tx, owner.tenantId));
  await ensurePublishedQv001(pool, publisher);
  return { questionnaire_version: QV_001_VERSION, published_now: true };
}
