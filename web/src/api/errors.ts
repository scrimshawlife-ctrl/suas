/** Error envelope every `/api/v0` failure uses: `{ "error": { "code", "message" } }`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Seconds from a `retry-after` header (sent with 429), or null when absent. */
  readonly retryAfterSeconds: number | null;

  constructor(
    status: number,
    code: string,
    message: string,
    retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Gate codes the API returns that screens branch on. */
export const GATE_CODES = {
  verificationRequired: 'VERIFICATION_REQUIRED',
  countyRequired: 'COUNTY_REQUIRED',
  mfaRequired: 'MFA_REQUIRED',
  forbidden: 'FORBIDDEN',
  // 403 on account deletion when the session's sign-in is too old; a fresh sign-in is needed.
  reauthenticationRequired: 'REAUTHENTICATION_REQUIRED',
} as const;

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

export function hasApiCode(value: unknown, code: string): boolean {
  return isApiError(value) && value.code === code;
}

/**
 * A read by the id in the address found nothing: 404 for an unknown id, 400 for one that is
 * not even well formed (only the path is checked on those reads). Neither changes on retry.
 */
export function isMissingRecord(value: unknown): boolean {
  return isApiError(value) && (value.status === 404 || value.status === 400);
}

/** Code of the 408 the client raises when a request gets no answer in time (`client.ts`). */
export const TIMEOUT_CODE = 'TIMEOUT';

/** No answer came back: the fetch failed (offline, dropped connection) or timed out (408). */
export function isConnectionError(value: unknown): boolean {
  return !isApiError(value) || value.status === 408;
}

/** 503 codes the API documents as "not offered here", not an outage: a retry gets the same answer. */
const NOT_AN_OUTAGE: ReadonlySet<string> = new Set(['ID_VERIFICATION_UNAVAILABLE']);

/**
 * The app wide query `retry` (`query-client.ts`): a 4xx, or a 503 that only says a feature is off
 * here, will not change on retry; any other 5xx or a dropped connection gets two more tries.
 */
export function retryServerErrors(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && (error.status < 500 || NOT_AN_OUTAGE.has(error.code))) return false;
  return failureCount < 2;
}

/**
 * Builds an ApiError from a failed response. A body that is not the documented envelope
 * (a proxy error page, an empty 502) still yields a typed error with a stable code.
 */
export async function apiErrorFromResponse(response: Response): Promise<ApiError> {
  let code = `HTTP_${response.status}`;
  let message = response.statusText || 'The request did not go through.';
  try {
    const body: unknown = await response.clone().json();
    if (typeof body === 'object' && body !== null && 'error' in body) {
      const envelope = (body as { error?: { code?: unknown; message?: unknown } }).error;
      if (typeof envelope?.code === 'string') code = envelope.code;
      if (typeof envelope?.message === 'string') message = envelope.message;
    }
  } catch {
    // Not JSON: keep the status based defaults.
  }
  return new ApiError(response.status, code, message, retryAfterSeconds(response));
}

/** `retry-after` as whole seconds; an HTTP date or junk value counts as absent. */
function retryAfterSeconds(response: Response): number | null {
  const raw = response.headers.get('retry-after');
  if (raw === null || !/^\d+$/.test(raw.trim())) return null;
  return Number.parseInt(raw.trim(), 10);
}
