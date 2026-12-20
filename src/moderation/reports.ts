/**
 * Reports (released in SUAS-specs 0.18.0, R22.13).
 *
 * A party of a request reports the other party: one of six reasons, a 1–500 character note, and
 * optionally one chat message the other party sent in a thread both were in. The server copies
 * its text now, so a later removal cannot erase it. Five reports per reporter per day. Filing also
 * blocks unless the reporter unticks "Also block". People who run the service read reports by command
 * (./operator.ts); nothing here scores, counts or acts on a report by itself.
 */

import { randomUUID } from 'node:crypto';
import { enforceRateLimit, type RateLimitSubject } from '../auth/rate-limit.js';
import { ResourceNotVisibleError } from '../authz/index.js';
import type { Queryable } from '../db/transaction.js';
import { appendAuditEvent } from '../events/index.js';
import { blockUser, type BlockUserResult } from './blocks.js';
import { findCitedMessage, resolveOtherParty } from './parties.js';

export const REPORT_REASONS = [
  'HARASSMENT',
  'THREAT',
  'SCAM_OR_MONEY',
  'UNSAFE_MEETING',
  'INAPPROPRIATE',
  'OTHER',
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_NOTE_MAX = 500;

/**
 * Five per reporter per day: one fixed 24-hour window on the database clock (UTC days). Spent
 * inside the filing transaction, so a refused or replayed report never spends it.
 */
export const REPORT_RATE_LIMIT = {
  bucket: 'moderation.report.day',
  limit: 5,
  windowSeconds: 24 * 60 * 60,
};

export interface FileReportInput {
  readonly tenantId: string;
  readonly reporterId: string;
  readonly serviceRequestId: string;
  readonly reason: ReportReason;
  readonly note: string;
  readonly chatMessageId?: string;
  readonly alsoBlock: boolean;
  /** The reporter's keyed subject for {@link REPORT_RATE_LIMIT}. */
  readonly rateLimitSubject: RateLimitSubject;
  readonly correlationId?: string;
}

export interface FileReportResult {
  readonly reportId: string;
  /** Present when `alsoBlock` was set. */
  readonly block?: BlockUserResult;
}

/**
 * File one report inside `tx`. The reported person is the other participant of the cited
 * message's thread, or else the caller's other party on the request; neither is a 404.
 */
export async function fileReport(tx: Queryable, input: FileReportInput): Promise<FileReportResult> {
  const { tenantId, reporterId, serviceRequestId } = input;
  let reportedId: string | undefined;
  let messageCopy: string | null = null;
  if (input.chatMessageId !== undefined) {
    const cited = await findCitedMessage(
      tx,
      tenantId,
      reporterId,
      serviceRequestId,
      input.chatMessageId,
    );
    reportedId = cited?.otherUserId;
    messageCopy = cited?.body ?? null;
  } else {
    reportedId = await resolveOtherParty(tx, tenantId, reporterId, serviceRequestId);
  }
  if (reportedId === undefined) throw new ResourceNotVisibleError();

  await enforceRateLimit(tx, REPORT_RATE_LIMIT, input.rateLimitSubject);

  const reportId = randomUUID();
  await tx.query(
    `INSERT INTO user_reports
       (report_id, tenant_id, reporter_user_id, reported_user_id, service_request_id, reason,
        note, chat_message_id, message_copy, message_sender_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      reportId,
      tenantId,
      reporterId,
      reportedId,
      serviceRequestId,
      input.reason,
      input.note,
      input.chatMessageId ?? null,
      messageCopy,
      // A cited message is always the reported person's own (findCitedMessage).
      input.chatMessageId === undefined ? null : reportedId,
    ],
  );
  // Ids and the reason only: the note and the message copy never enter an event.
  await appendAuditEvent(tx, {
    eventType: 'USER_REPORT_FILED',
    action: 'REPORT',
    targetType: 'user',
    targetId: reportedId,
    aggregateType: 'User',
    aggregateId: reporterId,
    tenantId,
    actorType: 'USER',
    actorId: reporterId,
    payload: { report_id: reportId, reason: input.reason },
    ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
  });

  if (!input.alsoBlock) return { reportId };
  const block = await blockUser(tx, {
    tenantId,
    blockerId: reporterId,
    blockedId: reportedId,
    ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
  });
  return { reportId, block };
}
