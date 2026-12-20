/**
 * Time travel for every flow (build choice B1): each helper moves one stored timestamp into
 * the past, as if that much time had gone by. The job worker (`runJobWorkerOnce`) then runs the
 * sweeps that act on it. No product code changes; LOCAL e2e database only.
 */

import { withDb } from '../helpers';

/** Pretends a request was sent `minutes` ago, so the widening delay has passed. This is the one
 * definition: every spec that moves a request's time imports it from here. */
export async function ageRequest(serviceRequestId: string, minutes: number): Promise<void> {
  await withDb((db) =>
    db.query(
      `UPDATE service_requests SET submitted_at = submitted_at - make_interval(mins => $2)
        WHERE service_request_id = $1`,
      [serviceRequestId, minutes],
    ),
  );
}

/** Every release of this request happened `minutes` earlier (R8.5 restarts the widening wait). */
export async function ageReleases(serviceRequestId: string, minutes: number): Promise<void> {
  await withDb((db) =>
    db.query(
      `UPDATE chat_threads SET released_at = released_at - make_interval(mins => $2)
        WHERE service_request_id = $1 AND released_at IS NOT NULL`,
      [serviceRequestId, minutes],
    ),
  );
}

/** This Veteran's active grants reached their expiry a minute ago (CONSENT.md §7). */
export async function expireGrants(veteranUserId: string): Promise<void> {
  await withDb((db) =>
    db.query(
      `UPDATE consent_grants SET expires_at = now() - interval '1 minute'
        WHERE veteran_user_id = $1 AND status = 'ACTIVE'`,
      [veteranUserId],
    ),
  );
}

/** This person's live sessions passed their absolute end a minute ago (AUTH.md §5). */
export async function expireSessions(userId: string): Promise<void> {
  await withDb((db) =>
    db.query(
      `UPDATE sessions SET expires_at = now() - interval '1 minute'
        WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    ),
  );
}

/** This person's live sessions were last used three hours ago (the idle limit is two). */
export async function idleSessions(userId: string): Promise<void> {
  await withDb((db) =>
    db.query(
      `UPDATE sessions SET last_seen_at = now() - interval '3 hours'
        WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    ),
  );
}

/** This admin's MFA step-up happened 16 minutes ago (the elevation lasts 15). */
export async function ageElevation(userId: string): Promise<void> {
  await withDb((db) =>
    db.query(
      `UPDATE sessions SET mfa_elevated_at = now() - interval '16 minutes'
        WHERE user_id = $1 AND mfa_elevated_at IS NOT NULL AND revoked_at IS NULL`,
      [userId],
    ),
  );
}

/** Moves every Check-In of this Veteran 25 hours back (the R8.10 resume window is 24 hours). */
export async function ageCheckIns(userId: string): Promise<void> {
  await withDb((db) =>
    db.query(
      `UPDATE check_ins SET started_at = started_at - interval '25 hours'
        WHERE veteran_user_id = $1`,
      [userId],
    ),
  );
}

/** Moves this request's needed-by day `days` earlier, as if those days had gone by (R22.2). */
export async function ageNeededBy(serviceRequestId: string, days: number): Promise<void> {
  await withDb((db) =>
    db.query(
      `UPDATE service_requests
          SET details = jsonb_set(details, '{needed_by_date}',
                to_jsonb(to_char((details->>'needed_by_date')::date - $2::int, 'YYYY-MM-DD')))
        WHERE service_request_id = $1 AND details ? 'needed_by_date'`,
      [serviceRequestId, days],
    ),
  );
}
