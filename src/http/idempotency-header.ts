/**
 * Shared Idempotency-Key header parsing for consequential `/api/v0` commands.
 *
 * Spec: SUAS-specs API.md §7.
 */

/**
 * 1 to 128 URL-safe characters: room for a UUID or a prefixed one, and short enough that the
 * stored key always fits its unique index (an over-long key was a 500, Round 23 S4).
 */
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export class MissingIdempotencyKeyError extends Error {
  readonly code = 'VALIDATION_FAILED';
  readonly httpStatus = 400;

  constructor() {
    super('Idempotency-Key header is required for this command (SUAS-specs API.md §7).');
    this.name = 'MissingIdempotencyKeyError';
  }
}

export class InvalidIdempotencyKeyError extends Error {
  readonly code = 'VALIDATION_FAILED';
  readonly httpStatus = 400;

  constructor() {
    super('Idempotency-Key must be 1 to 128 characters of A-Z, a-z, 0-9, ".", "_", ":" or "-".');
    this.name = 'InvalidIdempotencyKeyError';
  }
}

type IdempotencyHeader = string | string[] | undefined;

function headerValue(header: IdempotencyHeader): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** The trimmed key when the header holds a valid one, else undefined. Never throws. */
export function parseIdempotencyKey(header: IdempotencyHeader): string | undefined {
  const key = headerValue(header);
  return key !== undefined && IDEMPOTENCY_KEY_PATTERN.test(key) ? key : undefined;
}

/** The key a consequential command requires: 400 when it is missing or malformed. */
export function readIdempotencyKey(header: IdempotencyHeader): string {
  if (headerValue(header) === undefined) throw new MissingIdempotencyKeyError();
  const key = parseIdempotencyKey(header);
  if (key === undefined) throw new InvalidIdempotencyKeyError();
  return key;
}
