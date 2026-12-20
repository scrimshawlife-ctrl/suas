/**
 * Integration-test database helpers.
 *
 * SUAS-specs ENVIRONMENT.md §2: TEST is synthetic-only. All identifiers below are
 * generated UUIDs, not copied production data (TESTING.md §12).
 */

import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { testDatabaseUrl } from './env.js';
import { DB_CLOCK_MS_SQL, waitForBurstWindow } from './rate-window.js';

export function createTestPool(max = 6): Pool {
  return new Pool({ connectionString: testDatabaseUrl(), max });
}

/**
 * Clear kernel tables between tests.
 *
 * TRUNCATE is used deliberately: the append-only triggers on the event stores
 * reject row-level UPDATE and DELETE, which is the behavior under test.
 */
export async function resetKernelTables(pool: Pool): Promise<void> {
  await pool.query(`
    TRUNCATE data_operation_requests, processed_events, event_outbox, job_outbox, command_idempotency_records, audit_events,
             domain_events, consent_events, consent_grants, trusted_contacts,
             consent_template_versions, support_signals, check_in_responses, check_ins,
             answer_options, questions, questionnaire_versions,
             notification_delivery_callbacks, notifications,
             notification_preferences, helper_preferences, provider_webhook_deliveries, service_fulfillments,
             request_outcomes,
             fulfillment_attempts, referrals, resources, provider_adapter_configurations,
             service_providers, follow_ups, settlements, service_requests,
             contact_attempts, case_notes, case_assignments, support_cases,
             sessions, auth_challenges, auth_rate_limits,
             suas_admin_grants, chat_messages, chat_threads, service_request_drafts,
             resource_drafts, user_blocks, user_reports, users
    RESTART IDENTITY CASCADE
  `);
}

/** Synthetic tenant scope for a test. */
export function syntheticTenantId(): string {
  return randomUUID();
}

export function syntheticAggregateId(): string {
  return randomUUID();
}

/**
 * Closes the shared VA outage cooldown (migration 0025), as if VA had recovered. Its one row
 * serves every test file, so a suite that simulates VA outages closes it between them.
 */
export async function closeVaOutageCooldown(pool: Pool): Promise<void> {
  await pool.query(`UPDATE va_outage_cooldown
        SET consecutive_failures = 0, opened_at = NULL, probe_started_at = NULL`);
}

/**
 * Before a burst that must reach a rate limit: waits, if needed, so the burst (up to `burstMs`)
 * runs inside one fixed window of `windowSeconds` on the database clock (./rate-window.ts).
 */
export async function startInOneWindow(
  pool: Pool,
  windowSeconds: number,
  burstMs = 15_000,
): Promise<void> {
  const { rows } = await pool.query<{ now_ms: number }>(DB_CLOCK_MS_SQL);
  await waitForBurstWindow(Number(rows[0]?.now_ms), windowSeconds, burstMs);
}
