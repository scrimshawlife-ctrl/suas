/**
 * Claim/poll loop for the Postgres outbox (local choice pending D-022), shared by the
 * `job-worker` CLI and the AWS Lambda handler so there is one implementation.
 *
 * Each pass also runs the time-driven sweeps that no request enqueues work for (see
 * `SWEEPS`), so a scheduler running one pass (`once`) is the only schedule needed.
 */

import type { Pool } from 'pg';
import {
  CHALLENGE_ISSUE_WINDOW_SECONDS,
  CHALLENGE_VERIFY_WINDOW_SECONDS,
  pruneRateLimits,
} from '../auth/index.js';
import { runChallengeHousekeeping } from '../auth/challenge-housekeeping.js';
import {
  INVITE_LIMIT_PER_VETERAN,
  INVITE_LIMIT_PER_ADDRESS,
  INVITE_EMAIL_CAP_PER_RECIPIENT,
} from '../consent/invite-limits.js';
import { CHAT_ASSIST_RATE_LIMIT } from '../chat/assist.js';
import { CHAT_SEND_RATE_LIMIT } from '../chat/send.js';
import { REPORT_RATE_LIMIT } from '../moderation/reports.js';
import type { SuasConfig } from '../config/index.js';
import { expireDueGrants } from '../consent/index.js';
import { expireDueRequests } from '../coordination/expiry.js';
import {
  HELPER_APPROVAL_TIMEOUT_HOURS,
  releaseUnapprovedHelpers,
} from '../coordination/helper-approval-timeout.js';
import { OUTCOME_REMINDER_HOURS, remindPendingOutcomes } from '../coordination/outcome-reminder.js';
import { repairMissedRequestNotices } from '../coordination/request-notices.js';
import { widenDueRequests } from '../coordination/widening.js';
import { assertExpectedSchemaVersion, withTransaction } from '../db/index.js';
import { serializeError } from '../http/request-logging.js';
import { purgeStaleReservations } from '../idempotency/index.js';
import {
  expireOldReviews,
  LICENCE_CLOSE_JOB_TYPE,
  LICENCE_READ_JOB_TYPE,
} from '../identity/licence-review.js';
import { INTAKE_TURN_RATE_LIMIT } from '../intake/limits.js';
import { createChannelRegistry, deliverQueuedInApp } from '../notifications/index.js';
import { claimDueWork, markFollowUpDue } from '../settlement/index.js';
import { abandonStaleCheckIns, requeueUnsettledCheckIns } from '../signals/index.js';
import { createObjectStoragePort } from '../storage/index.js';
import {
  claimDueJobs,
  deferJob,
  holdJobLease,
  markJobFailed,
  markJobSucceeded,
  PostgresOutboxJobQueue,
  renewJobLease,
  reopenDeadLetter,
  type JobOutboxRow,
} from './postgres-outbox-queue.js';
import {
  createDeadLetterHandlers,
  createJobHandlers,
  DeferJobError,
  licenceCloseHandler,
  licenceReadHandler,
  type DeadLetterWork,
  type JobWork,
} from './handlers.js';

export interface JobWorkerOptions {
  readonly pool: Pool;
  readonly config: SuasConfig;
  /** Lease owner recorded on claimed rows. */
  readonly owner: string;
  /** One pass (sweeps plus one claim batch), then return. Otherwise loop until stopped. */
  readonly once: boolean;
  readonly limit: number;
  /** Once aborted, the current batch finishes and no new pass starts. */
  readonly signal?: AbortSignal;
}

const IDLE_POLL_MS = 2000;

// Unknown buckets are retained until their policy is registered here.
const RATE_LIMIT_WINDOWS = [
  { bucket: 'auth.challenge.issue', windowSeconds: CHALLENGE_ISSUE_WINDOW_SECONDS.value },
  { bucket: 'auth.challenge.verify', windowSeconds: CHALLENGE_VERIFY_WINDOW_SECONDS.value },
  INVITE_LIMIT_PER_VETERAN,
  INVITE_LIMIT_PER_ADDRESS,
  INVITE_EMAIL_CAP_PER_RECIPIENT,
  CHAT_ASSIST_RATE_LIMIT,
  CHAT_SEND_RATE_LIMIT,
  INTAKE_TURN_RATE_LIMIT,
  REPORT_RATE_LIMIT,
];

function log(record: Record<string, unknown>): void {
  console.log(JSON.stringify(record));
}

function logError(record: Record<string, unknown>): void {
  console.error(JSON.stringify(record));
}

/** Error name, code and stack frames only: a message can carry PII or SQL detail (A4-07). */
function logFailure(record: Record<string, unknown>, error: unknown): void {
  logError({ ...record, ...serializeError(error) });
}

interface Sweep {
  readonly name: string;
  run(pool: Pool, config: SuasConfig): Promise<void>;
}

const SWEEPS: readonly Sweep[] = [
  // Request widening (V1_PROJECT_PLAN.md F6).
  {
    name: 'widening',
    run: async (pool) => {
      const { widened, delayMinutes } = await widenDueRequests(pool);
      for (const request of widened) {
        log({
          msg: 'request_widened',
          service_request_id: request.serviceRequestId,
          from_county: request.fromCounty,
          reached_counties: request.reachedCounties,
          delay_minutes: delayMinutes,
        });
      }
    },
  },
  // Request expiry (R8.4, DISPATCH.md §14.6).
  {
    name: 'expiry',
    run: async (pool) => {
      const { expired, ttlHours, noticeFailures } = await expireDueRequests(pool);
      for (const request of expired) {
        log({
          msg: 'request_expired',
          service_request_id: request.serviceRequestId,
          ttl_hours: ttlHours,
        });
      }
      if (noticeFailures > 0) {
        logError({ msg: 'sweep_notice_failed', sweep: 'expiry', failed: noticeFailures });
      }
    },
  },
  // An accept left unapproved for 24 hours is released (R19.3 / D-069, answer 3d).
  {
    name: 'helper_approval_timeout',
    run: async (pool) => {
      const { released, noticeFailures } = await releaseUnapprovedHelpers(pool);
      for (const request of released) {
        log({
          msg: 'helper_approval_timed_out',
          service_request_id: request.serviceRequestId,
          timeout_hours: HELPER_APPROVAL_TIMEOUT_HOURS,
        });
      }
      if (noticeFailures > 0) {
        logError({
          msg: 'sweep_notice_failed',
          sweep: 'helper_approval_timeout',
          failed: noticeFailures,
        });
      }
    },
  },
  // A done request left unanswered for 24 hours reminds its requester once per fulfil (R22 F3).
  {
    name: 'outcome_reminder',
    run: async (pool) => {
      const { reminded, noticeFailures } = await remindPendingOutcomes(pool);
      for (const request of reminded) {
        log({
          msg: 'outcome_reminder_sent',
          service_request_id: request.serviceRequestId,
          reminder_hours: OUTCOME_REMINDER_HOURS,
        });
      }
      if (noticeFailures > 0) {
        logError({ msg: 'sweep_notice_failed', sweep: 'outcome_reminder', failed: noticeFailures });
      }
    },
  },
  // Expiry and release notices whose post-commit write failed (DISPATCH.md §14.6, §14.7).
  {
    name: 'request_notice_repair',
    run: async (pool) => {
      const { repaired, failed } = await repairMissedRequestNotices(pool);
      if (repaired > 0) log({ msg: 'request_notices_repaired', count: repaired });
      if (failed > 0) logError({ msg: 'sweep_notice_failed', sweep: 'notice_repair', failed });
    },
  },
  // IN_APP rows left QUEUED by earlier builds (NOTIFICATIONS.md §6).
  {
    name: 'in_app_delivery',
    run: async (pool) => {
      const delivered = await deliverQueuedInApp(pool);
      if (delivered > 0) log({ msg: 'in_app_delivered', count: delivered });
    },
  },
  // CHECKINS.md §6 rules 6-7: a completed Check-In whose signal job was lost gets it back.
  {
    name: 'check_in_signal_requeue',
    run: async (pool) => {
      const { requeued } = await requeueUnsettledCheckIns(pool, new PostgresOutboxJobQueue(pool));
      if (requeued > 0) log({ msg: 'check_in_signals_requeued', count: requeued });
    },
  },
  // Check-In idle sweep (R8.10).
  {
    name: 'check_in_idle',
    run: async (pool) => {
      const { abandoned } = await abandonStaleCheckIns(pool);
      if (abandoned > 0) log({ msg: 'check_ins_abandoned', count: abandoned });
    },
  },
  // Follow-Up due work (FOLLOWUP.md §5, §9): one FOLLOWUP_DUE per schedule version.
  {
    name: 'follow_up_due',
    run: async (pool) => {
      let marked = 0;
      for (const { tenantId, item } of await claimDueWork(pool)) {
        if ((await markFollowUpDue(pool, tenantId, item)).transitioned) marked += 1;
      }
      if (marked > 0) log({ msg: 'follow_ups_due', count: marked });
    },
  },
  // Grants past expires_at become EXPIRED with their ConsentEvent (CONSENT.md §7, §8).
  {
    name: 'consent_expiry',
    run: async (pool) => {
      const expired = await withTransaction(pool, (tx) => expireDueGrants(tx));
      if (expired > 0) log({ msg: 'consent_grants_expired', count: expired });
    },
  },
  // Elapsed rate-limit windows (AUTH.md §3): abuse-control state, not records.
  {
    name: 'rate_limit_prune',
    run: async (pool) => {
      let pruned = 0;
      for (const policy of RATE_LIMIT_WINDOWS) {
        pruned += await pruneRateLimits(pool, policy.windowSeconds, [policy.bucket]);
      }
      if (pruned > 0) log({ msg: 'rate_limits_pruned', count: pruned });
    },
  },
  // Idempotency reservations that never completed (Round 23 S13): bounded batches per pass.
  {
    name: 'idempotency_reservation_purge',
    run: async (pool) => {
      const purged = await purgeStaleReservations(pool);
      if (purged > 0) log({ msg: 'idempotency_reservations_purged', count: purged });
    },
  },
  // Licence reviews past their photo window become PHOTOS_EXPIRED (R10.1 §2.3, released in 0.10.0).
  {
    name: 'licence_expiry',
    run: async (pool, config) => {
      const expired = await expireOldReviews({ pool, storage: createObjectStoragePort(config) });
      if (expired > 0) log({ msg: 'licence_reviews_expired', count: expired });
    },
  },
  // R21.4 (SUAS-specs 0.14.0): the account sweep is retired; its sign-in housekeeping stays, on
  // STAGING as before. Counts only: an address never reaches the log.
  {
    name: 'auth_challenge_housekeeping',
    run: async (pool, config) => {
      if (config.environment !== 'STAGING') return;
      const { challengesDeleted, rateLimitWindowsDeleted } = await runChallengeHousekeeping(pool);
      if (challengesDeleted > 0 || rateLimitWindowsDeleted > 0) {
        log({
          msg: 'auth_challenge_housekeeping',
          challenges_deleted: challengesDeleted,
          rate_limit_windows_deleted: rateLimitWindowsDeleted,
        });
      }
    },
  },
];

/**
 * A failed sweep is logged and does not stop the others or the outbox drain: the next
 * pass repeats it, and each sweep is idempotent.
 */
async function runSweeps(pool: Pool, config: SuasConfig): Promise<void> {
  for (const sweep of SWEEPS) {
    try {
      await sweep.run(pool, config);
    } catch (error: unknown) {
      logFailure({ msg: 'sweep_failed', sweep: sweep.name }, error);
    }
  }
}

/**
 * Job types capped per pass, with their lease. One licence read (a reader call of up to
 * 75 s) per pass keeps a pass inside the 2-minute worker; its lease outlasts the worker,
 * so an overlapping pass cannot claim the same read again.
 */
export const PER_PASS_JOB_LIMITS: Readonly<Record<string, { limit: number; leaseMs: number }>> = {
  [LICENCE_READ_JOB_TYPE]: { limit: 1, leaseMs: 150_000 },
};

/** One pass's batch: up to `limit` uncapped jobs, plus each capped type up to its cap. */
async function claimPass(pool: Pool, owner: string, limit: number): Promise<JobOutboxRow[]> {
  const capped = Object.entries(PER_PASS_JOB_LIMITS);
  const claimed = [
    ...(await claimDueJobs(pool, { owner, limit, exceptJobTypes: capped.map(([type]) => type) })),
  ];
  for (const [jobType, cap] of capped) {
    claimed.push(...(await claimDueJobs(pool, { owner, jobType, ...cap })));
  }
  return claimed;
}

async function handleJob(
  handlers: Readonly<Record<string, JobWork>>,
  job: JobOutboxRow,
): Promise<void> {
  const handler = handlers[job.jobType];
  // Unknown types stay leased until retry/DLQ so operators notice.
  if (handler === undefined) {
    throw new Error(`no handler registered for job type ${job.jobType}`);
  }
  await handler(job);
}

async function settleDeadLetter(
  pool: Pool,
  handlers: Readonly<Record<string, DeadLetterWork>>,
  job: JobOutboxRow,
  lastError: string,
): Promise<void> {
  const handler = handlers[job.jobType];
  if (handler === undefined) return;
  try {
    await handler(job, lastError);
  } catch (error: unknown) {
    if (error instanceof DeferJobError && (await reopenDeadLetter(pool, job, error.delayMs))) {
      log({ msg: 'job_deferred', job_id: job.jobId, job_type: job.jobType });
      return;
    }
    logFailure(
      {
        msg: 'job_failed',
        job_id: job.jobId,
        job_type: job.jobType,
        status: 'DEAD_LETTER_SETTLE_FAILED',
      },
      error,
    );
  }
}

/** Waits `ms`, or less when the signal aborts, without leaving a listener behind. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runJobWorker(options: JobWorkerOptions): Promise<void> {
  const { pool, config, owner, once, limit, signal } = options;
  // ENVIRONMENT.md §9: refuse a schema this build cannot operate against before any work.
  await assertExpectedSchemaVersion(pool);

  const outbox = new PostgresOutboxJobQueue(pool);
  const handlers = {
    ...createJobHandlers({
      pool,
      config,
      channels: createChannelRegistry(config),
      getJobQueue: () => outbox,
    }),
    // Worker-only: a durable queue leaves the slow licence read and the close to this loop.
    [LICENCE_READ_JOB_TYPE]: licenceReadHandler(pool, config),
    [LICENCE_CLOSE_JOB_TYPE]: licenceCloseHandler(pool, config),
  };
  const deadLetterHandlers = createDeadLetterHandlers(pool);

  while (signal?.aborted !== true) {
    await runSweeps(pool, config);
    const claimed = await claimPass(pool, owner, limit);
    if (claimed.length === 0) {
      if (once) break;
      await pause(IDLE_POLL_MS, signal);
      continue;
    }

    for (const job of claimed) {
      // The batch runs serially, so a job's claim-time lease can run out while it waits.
      // Renewing first gives it a full lease, or finds another worker reclaimed it; the
      // heartbeat then keeps it while the handler runs.
      const leaseMs = PER_PASS_JOB_LIMITS[job.jobType]?.leaseMs;
      const leaseOptions = leaseMs !== undefined ? { leaseMs } : {};
      if (!(await renewJobLease(pool, job, leaseOptions))) {
        log({ msg: 'job_lease_lost', job_id: job.jobId, job_type: job.jobType });
        continue;
      }
      try {
        await holdJobLease(pool, job, () => handleJob(handlers, job), leaseOptions);
        const settled = await markJobSucceeded(pool, job);
        log({
          msg: settled ? 'job_succeeded' : 'job_lease_lost',
          job_id: job.jobId,
          job_type: job.jobType,
          attempts: job.attempts,
        });
      } catch (error: unknown) {
        if (error instanceof DeferJobError) {
          const deferred = await deferJob(pool, job, error.delayMs);
          log({
            msg: deferred ? 'job_deferred' : 'job_lease_lost',
            job_id: job.jobId,
            job_type: job.jobType,
          });
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        const status = await markJobFailed(pool, { lease: job, error: message });
        logFailure({ msg: 'job_failed', job_id: job.jobId, job_type: job.jobType, status }, error);
        if (status === 'DEAD_LETTER')
          await settleDeadLetter(pool, deadLetterHandlers, job, message);
      }
    }

    if (once) break;
  }
}
