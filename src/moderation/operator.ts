/**
 * Operator actions on reports and accounts (released in SUAS-specs 0.18.0, R22.14).
 *
 * A person who runs the service lists, reads and dismisses reports and suspends or unsuspends an
 * account: on early access through the migrate Lambda's named actions, locally through
 * `npm run moderation`. Not an admin surface. Every action names its operator, a self-declared
 * name nobody verifies, recorded as the actor id `operator:<name>` (actor type `SYSTEM`) and as
 * `operator` in the payload; a repeat of a write changes nothing. `show` returns the
 * report's own note and copied message, the one part of a chat an operator may read (§14.10 as
 * amended by R22.14 (a)). Nothing here decides an outcome by itself.
 */

import type { Pool } from 'pg';
import { z } from 'zod';
import { assertExpectedSchemaVersion, withTransaction, type Queryable } from '../db/index.js';
import { revokeAllUserSessions } from '../auth/index.js';
import { appendAuditEvent } from '../events/index.js';
import { setUserStatus } from '../identity/users.js';
import { notifyReleasedRequesters, releaseHoldsOfInTx, type ReleasedHold } from './holds.js';

/** A short plain name, safe to store as an actor id and to show in a log. */
const OPERATOR_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

export const MODERATION_ACTIONS = [
  'moderation-list',
  'moderation-show',
  'moderation-dismiss',
  'moderation-suspend',
  'moderation-unsuspend',
] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

/** The action's arguments, as the invoke payload or the CLI passes them. */
export interface ModerationArguments {
  /** Who runs the action: required, at most 64 letters, digits, `.`, `_` or `-`. */
  readonly operator?: unknown;
  readonly report_id?: unknown;
  readonly user_id?: unknown;
  readonly limit?: unknown;
}

/** A refusal before any write; the message names the rule, never a person's data. */
export class ModerationRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModerationRefusedError';
  }
}

export function isModerationAction(action: string): action is ModerationAction {
  return (MODERATION_ACTIONS as readonly string[]).includes(action);
}

function uuidArgument(value: unknown, name: 'report_id' | 'user_id'): string {
  const parsed = z.string().uuid().safeParse(value);
  if (!parsed.success) throw new ModerationRefusedError(`\`${name}\` must be a UUID.`);
  return parsed.data;
}

/** The self-declared operator name every operator action requires (R22.15 (a)); refuses anything else. */
export function operatorName(value: unknown): string {
  if (typeof value !== 'string' || !OPERATOR_NAME.test(value)) {
    throw new ModerationRefusedError(
      '`operator` must name who runs the action: 1 to 64 letters, digits, ".", "_" or "-".',
    );
  }
  return value;
}

/**
 * The actor id of every operator write. The prefix keeps a self-declared name from passing for a
 * user id or a job's actor id in any audit, notice or approval query.
 */
export function operatorActorId(operator: string): string {
  return `operator:${operator}`;
}

function limitArgument(value: unknown): number {
  if (value === undefined) return DEFAULT_LIST_LIMIT;
  const parsed = z.coerce.number().int().min(1).max(MAX_LIST_LIMIT).safeParse(value);
  if (!parsed.success) {
    throw new ModerationRefusedError(
      `\`limit\` must be a whole number from 1 to ${MAX_LIST_LIMIT}.`,
    );
  }
  return parsed.data;
}

function auditOperator(
  tx: Queryable,
  operator: string,
  event: {
    readonly eventType: string;
    readonly action: string;
    readonly tenantId: string;
    readonly target: { readonly type: 'user_report' | 'user'; readonly id: string };
    readonly payload: Record<string, string>;
  },
) {
  return appendAuditEvent(tx, {
    eventType: event.eventType,
    action: event.action,
    targetType: event.target.type,
    targetId: event.target.id,
    aggregateType: event.target.type === 'user' ? 'User' : 'UserReport',
    aggregateId: event.target.id,
    tenantId: event.tenantId,
    actorType: 'SYSTEM',
    actorId: operatorActorId(operator),
    payload: { ...event.payload, operator },
  });
}

/** Open reports, newest first: ids, reason and time. Each listed report is audited as read. */
async function listOpenReports(pool: Pool, operator: string, limit: number) {
  return withTransaction(pool, async (tx) => {
    const result = await tx.query<{
      report_id: string;
      tenant_id: string;
      reason: string;
      created_at: Date;
    }>(
      `SELECT report_id, tenant_id, reason, created_at FROM user_reports
        WHERE status = 'OPEN'
        ORDER BY created_at DESC, report_id DESC
        LIMIT $1`,
      [limit],
    );
    for (const row of result.rows) {
      await auditOperator(tx, operator, {
        eventType: 'USER_REPORT_LISTED',
        action: 'READ',
        tenantId: row.tenant_id,
        target: { type: 'user_report', id: row.report_id },
        payload: { report_id: row.report_id },
      });
    }
    return {
      reports: result.rows.map((row) => ({
        report_id: row.report_id,
        reason: row.reason,
        created_at: row.created_at.toISOString(),
      })),
    };
  });
}

/** One report: its note, its message copy, both user ids and the request id. */
async function showReport(pool: Pool, operator: string, reportId: string) {
  return withTransaction(pool, async (tx) => {
    const result = await tx.query<{
      tenant_id: string;
      status: string;
      reason: string;
      note: string | null;
      message_copy: string | null;
      message_sender_user_id: string | null;
      reporter_user_id: string | null;
      reported_user_id: string;
      service_request_id: string;
      created_at: Date;
    }>(
      `SELECT tenant_id, status, reason, note, message_copy, message_sender_user_id,
              reporter_user_id, reported_user_id, service_request_id, created_at
         FROM user_reports WHERE report_id = $1`,
      [reportId],
    );
    const row = result.rows[0];
    if (row === undefined) throw new ModerationRefusedError('No report with that `report_id`.');
    await auditOperator(tx, operator, {
      eventType: 'USER_REPORT_VIEWED',
      action: 'READ',
      tenantId: row.tenant_id,
      target: { type: 'user_report', id: reportId },
      payload: { report_id: reportId },
    });
    return {
      report: {
        report_id: reportId,
        status: row.status,
        reason: row.reason,
        note: row.note,
        message_copy: row.message_copy,
        message_sender_user_id: row.message_sender_user_id,
        reporter_user_id: row.reporter_user_id,
        reported_user_id: row.reported_user_id,
        service_request_id: row.service_request_id,
        created_at: row.created_at.toISOString(),
      },
    };
  });
}

async function dismissReport(pool: Pool, operator: string, reportId: string) {
  return withTransaction(pool, async (tx) => {
    const current = await tx.query<{ tenant_id: string; status: string }>(
      `SELECT tenant_id, status FROM user_reports WHERE report_id = $1 FOR UPDATE`,
      [reportId],
    );
    const row = current.rows[0];
    if (row === undefined) throw new ModerationRefusedError('No report with that `report_id`.');
    if (row.status !== 'OPEN') return { report_id: reportId, changed: false };
    await tx.query(
      `UPDATE user_reports SET status = 'DISMISSED', dismissed_at = now() WHERE report_id = $1`,
      [reportId],
    );
    await auditOperator(tx, operator, {
      eventType: 'USER_REPORT_DISMISSED',
      action: 'DISMISS',
      tenantId: row.tenant_id,
      target: { type: 'user_report', id: reportId },
      payload: { report_id: reportId },
    });
    return { report_id: reportId, changed: true };
  });
}

/** Lock an account and read its status; only an unknown id is refused. */
async function lockAccount(tx: Queryable, userId: string) {
  const result = await tx.query<{ tenant_id: string; status: string; deleted: boolean }>(
    `SELECT tenant_id, status, deleted_at IS NOT NULL AS deleted FROM users
      WHERE user_id = $1 FOR UPDATE`,
    [userId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new ModerationRefusedError('No account with that `user_id`.');
  return row;
}

/**
 * Whether this flow suspended the account: the latest suspend or unsuspend Audit Event for it is a
 * `USER_SUSPENDED`. A status set any other way is not this flow's to undo.
 */
async function suspendedByOperator(tx: Queryable, userId: string): Promise<boolean> {
  const result = await tx.query<{ event_type: string }>(
    `SELECT event_type FROM audit_events
      WHERE target_type = 'user' AND target_id = $1
        AND event_type IN ('USER_SUSPENDED', 'USER_UNSUSPENDED')
      ORDER BY recorded_at DESC, occurred_at DESC
      LIMIT 1`,
    [userId],
  );
  return result.rows[0]?.event_type === 'USER_SUSPENDED';
}

export interface SuspendOutcome {
  readonly changed: boolean;
  /** The account status after the action. */
  readonly status: string;
  readonly released: readonly ReleasedHold[];
}

/**
 * Suspend a live `ACTIVE` account with the existing `setUserStatus`; any other account (invited,
 * revoked, deleted or already suspended) is left as it is, and nothing is written. Every session
 * is revoked in the same transaction, so none outlives the suspension or an unsuspend. The
 * account row stays locked to the commit, so an accept by this person waits and then sees the
 * status. The person's live holds end as System releases after the status change; the caller
 * sends the requesters' notices after the commit.
 */
export async function suspendAccountInTx(
  tx: Queryable,
  userId: string,
  operator: string,
): Promise<SuspendOutcome> {
  const account = await lockAccount(tx, userId);
  if (account.status !== 'ACTIVE' || account.deleted) {
    return { changed: false, status: account.status, released: [] };
  }
  await setUserStatus(tx, account.tenant_id, userId, 'SUSPENDED');
  await revokeAllUserSessions(tx, userId, 'USER_SUSPENDED');
  await auditOperator(tx, operator, {
    eventType: 'USER_SUSPENDED',
    action: 'SUSPEND',
    tenantId: account.tenant_id,
    target: { type: 'user', id: userId },
    payload: { user_id: userId },
  });
  const released = await releaseHoldsOfInTx(
    tx,
    account.tenant_id,
    userId,
    operatorActorId(operator),
  );
  return { changed: true, status: 'SUSPENDED', released };
}

async function suspendAccount(pool: Pool, operator: string, userId: string) {
  const outcome = await withTransaction(pool, (tx) => suspendAccountInTx(tx, userId, operator));
  const noticeFailures = await notifyReleasedRequesters(pool, outcome.released);
  return {
    user_id: userId,
    changed: outcome.changed,
    status: outcome.status,
    released_service_request_ids: outcome.released.map((hold) => hold.serviceRequestId),
    notice_failures: noticeFailures,
  };
}

/**
 * Restore `ACTIVE` only to a live account this flow suspended. Old sessions stay revoked, so the
 * person signs in again; holds released by the suspension stay released.
 */
async function unsuspendAccount(pool: Pool, operator: string, userId: string) {
  return withTransaction(pool, async (tx) => {
    const account = await lockAccount(tx, userId);
    const unchanged = { user_id: userId, changed: false, status: account.status };
    if (account.status !== 'SUSPENDED' || account.deleted) return unchanged;
    if (!(await suspendedByOperator(tx, userId))) return unchanged;
    await setUserStatus(tx, account.tenant_id, userId, 'ACTIVE');
    await auditOperator(tx, operator, {
      eventType: 'USER_UNSUSPENDED',
      action: 'UNSUSPEND',
      tenantId: account.tenant_id,
      target: { type: 'user', id: userId },
      payload: { user_id: userId },
    });
    return { user_id: userId, changed: true, status: 'ACTIVE' };
  });
}

/** Run one operator action. Arguments are checked before the schema version and any write. */
export async function runModerationAction(
  pool: Pool,
  action: ModerationAction,
  args: ModerationArguments,
): Promise<Record<string, unknown>> {
  const operator = operatorName(args.operator);
  const run = (() => {
    switch (action) {
      case 'moderation-list': {
        const limit = limitArgument(args.limit);
        return () => listOpenReports(pool, operator, limit);
      }
      case 'moderation-show': {
        const reportId = uuidArgument(args.report_id, 'report_id');
        return () => showReport(pool, operator, reportId);
      }
      case 'moderation-dismiss': {
        const reportId = uuidArgument(args.report_id, 'report_id');
        return () => dismissReport(pool, operator, reportId);
      }
      case 'moderation-suspend': {
        const userId = uuidArgument(args.user_id, 'user_id');
        return () => suspendAccount(pool, operator, userId);
      }
      case 'moderation-unsuspend': {
        const userId = uuidArgument(args.user_id, 'user_id');
        return () => unsuspendAccount(pool, operator, userId);
      }
    }
  })();
  // ENVIRONMENT.md §9: refuse a schema this build cannot operate against.
  await assertExpectedSchemaVersion(pool);
  return run();
}
