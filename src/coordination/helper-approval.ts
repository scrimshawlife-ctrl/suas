/**
 * The Veteran approves or declines the helper who accepted their request. Proposal R19.3 / D-069
 * (suas-specs Round 19, not released): until the Veteran approves, the helper sees category,
 * summary, timing and county only, neither side may chat, and the helper cannot START or
 * FULFILL. Declining works like a release run by the requester: the holder and approval go, the
 * chat closes, the request reopens. An unanswered offer times out (helper-approval-timeout.ts).
 */

import { appendAuditEvent } from '../events/index.js';
import type { Queryable } from '../db/transaction.js';
import { StaleRequestStateError } from './request-transitions.js';
import {
  executeServiceRequestCommandInTx,
  findServiceRequest,
  ServiceRequestNotFoundError,
  type ServiceRequest,
} from './requests.js';

export const HELPER_APPROVAL_DECISIONS = ['APPROVE', 'DECLINE'] as const;
export type HelperApprovalDecision = (typeof HELPER_APPROVAL_DECISIONS)[number];

/** Stored as the request's status_reason; fixed so no free text is kept. */
const DECLINE_REASON = 'Declined by the requester';

export interface HelperApprovalInput {
  readonly tenantId: string;
  readonly serviceRequestId: string;
  /** The requester; the caller has checked they own the request. */
  readonly veteranUserId: string;
  readonly decision: HelperApprovalDecision;
  readonly correlationId?: string;
}

export interface HelperApprovalResult {
  readonly serviceRequest: ServiceRequest;
  /** Who held the request when the decision was made, for the decline notice. */
  readonly helperUserId: string;
}

/**
 * Records the decision under the request row lock. Only an ACCEPTED request with a holder has a
 * helper to approve (409 STALE_STATE otherwise); approving twice changes nothing.
 */
export async function decideHelperInTx(
  tx: Queryable,
  input: HelperApprovalInput,
): Promise<HelperApprovalResult> {
  const locked = await tx.query<{
    status: string;
    case_id: string;
    category: string;
    accepted_by_user_id: string | null;
    helper_approved_at: Date | null;
  }>(
    `SELECT status, case_id, category, accepted_by_user_id, helper_approved_at
       FROM service_requests
      WHERE tenant_id = $1 AND service_request_id = $2
      FOR UPDATE`,
    [input.tenantId, input.serviceRequestId],
  );
  const row = locked.rows[0];
  if (row === undefined) throw new ServiceRequestNotFoundError();
  const helperUserId = row.accepted_by_user_id;
  if (row.status !== 'ACCEPTED' || helperUserId === null) {
    throw new StaleRequestStateError('ACCEPTED', row.status as ServiceRequest['status']);
  }
  const correlation =
    input.correlationId !== undefined ? { correlationId: input.correlationId } : {};

  if (input.decision === 'DECLINE') {
    const serviceRequest = await executeServiceRequestCommandInTx(tx, {
      tenantId: input.tenantId,
      serviceRequestId: input.serviceRequestId,
      command: 'RELEASE',
      actorId: input.veteranUserId,
      actorType: 'VETERAN',
      releasedByRequester: true,
      reason: DECLINE_REASON,
      ...correlation,
    });
    return { serviceRequest, helperUserId };
  }

  if (row.helper_approved_at === null) {
    await tx.query(
      `UPDATE service_requests SET helper_approved_at = now(), updated_at = now()
        WHERE tenant_id = $1 AND service_request_id = $2`,
      [input.tenantId, input.serviceRequestId],
    );
    // Ids only, as for the release audit.
    await appendAuditEvent(tx, {
      eventType: 'SERVICE_REQUEST_HELPER_APPROVED',
      action: 'APPROVE_HELPER',
      targetType: 'ServiceRequest',
      targetId: input.serviceRequestId,
      aggregateType: 'ServiceRequest',
      aggregateId: input.serviceRequestId,
      tenantId: input.tenantId,
      actorType: 'VETERAN',
      actorId: input.veteranUserId,
      payload: { case_id: row.case_id, category: row.category, helper_user_id: helperUserId },
      ...correlation,
    });
  }
  const serviceRequest = await findServiceRequest(tx, input.tenantId, input.serviceRequestId);
  if (serviceRequest === undefined) throw new ServiceRequestNotFoundError();
  return { serviceRequest, helperUserId };
}
