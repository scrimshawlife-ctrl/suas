/**
 * How many requests one helper may hold at once. Proposal R19.2 / D-068 (suas-specs Round 19,
 * not released): a helper holds at most three non-terminal requests, so one account cannot take
 * every open request in a county and leave Veterans waiting on someone who never comes.
 */

export const MAX_ACTIVE_HELPER_ACCEPTS = 3;

/** The helper already holds `MAX_ACTIVE_HELPER_ACCEPTS` requests that are not finished. */
export class HelperAcceptLimitError extends Error {
  readonly code = 'HELPER_ACCEPT_LIMIT';
  readonly httpStatus = 409;

  constructor() {
    super(
      `You already hold ${String(MAX_ACTIVE_HELPER_ACCEPTS)} requests. Finish or release one before accepting another.`,
    );
    this.name = 'HelperAcceptLimitError';
  }
}
