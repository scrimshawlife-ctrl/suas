import { GATE_CODES, isApiError, isConnectionError } from '../../api/errors';
import { paths } from '../../app/paths';
import {
  NEEDED_BY_PART_MESSAGE,
  NEEDED_BY_RANGE_MESSAGE,
  type FieldErrors,
} from './request-fields';

const MEETING_PLACE_REJECTED = /meeting[_ ]place/i;

/** Where a gate error sends the person. `undefined` means it is not a gate error. */
export function gateRedirect(error: unknown): string | undefined {
  if (!isApiError(error)) return undefined;
  if (error.code === GATE_CODES.verificationRequired) return paths.verify;
  if (error.code === GATE_CODES.countyRequired) return paths.welcome;
  return undefined;
}

/**
 * The form field a 422 points at, so the form can mark it: a missing meeting place, a needed-by
 * date out of range, or a needed-by date without its part. `undefined` for any other error.
 */
export function requestFieldErrors(error: unknown): FieldErrors | undefined {
  if (!isApiError(error) || error.status !== 422) return undefined;
  if (error.code === 'NEEDED_BY_OUT_OF_RANGE') return { neededByDate: NEEDED_BY_RANGE_MESSAGE };
  if (error.code === 'NEEDED_BY_INCOMPLETE') return { neededByPart: NEEDED_BY_PART_MESSAGE };
  if (MEETING_PLACE_REJECTED.test(error.message)) {
    return { meetingPlace: 'Tell us where the helper should meet you.' };
  }
  return undefined;
}

/** A requester-only write refused in the browser because the viewer did not ask for help. */
export class NotRequesterError extends Error {
  constructor() {
    super('Only the person who asked for help can approve or decline.');
    this.name = 'NotRequesterError';
  }
}

/** Plain words for a failed write. Never the raw server message, never red. */
export function requestErrorMessage(error: unknown): string {
  if (error instanceof NotRequesterError) return error.message;
  if (!isApiError(error) || isConnectionError(error)) {
    return 'That did not go through. Check your connection and try again.';
  }
  if (error.status === 403) {
    // The same words for every role: the reader may be the requester or the helper.
    return error.code === GATE_CODES.forbidden
      ? "You can't do that on this request."
      : 'You do not have access to that.';
  }
  if (error.status === 404) return 'We could not find that request.';
  if (error.status === 409) {
    return 'This changed while you were looking. Reload the page to see where it stands.';
  }
  if (error.status === 413) return 'What you entered is too long. Shorten it and try again.';
  if (error.status === 422 || error.status === 400) {
    return 'Some of what you entered needs another look.';
  }
  if (error.status === 429) return 'Too many tries. Wait a moment and try again.';
  if (error.status >= 500) return 'Something went wrong on our side. Try again.';
  return 'That did not go through. Try again.';
}
