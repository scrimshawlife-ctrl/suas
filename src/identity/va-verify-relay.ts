/**
 * Wire contract of the outside-VPC VA verify function (VA_CONFIRMATION_FLOW W9 item 4, released
 * in 0.10.0). The API sends one projection; the function answers with only the normalized result
 * and failure class. snake_case JSON, like the email relay. Both sides also name the VA
 * environment (R21.6 security review), so an attempt recorded as PRODUCTION was answered there.
 */

import { z } from 'zod';
import {
  VA_CONFIRMATION_FAILURE_CLASSES,
  vaConfirmationProjectionSchema,
  type VaEnvironment,
  type VeteranConfirmationResult,
} from './va-confirmation.js';

const providerEnvironment = z.enum(['SANDBOX', 'PRODUCTION']);

/**
 * The environment the API will record the answer as, and the projection. Unknown keys are
 * refused at both levels (D035 §8).
 */
export const vaVerifyRequestSchema = z
  .object({ provider_environment: providerEnvironment, projection: vaConfirmationProjectionSchema })
  .strict();

// Absent only when the function refused before it knew its own target.
const environmentLabel = providerEnvironment.optional();

// Each status carries exactly what D035 §10 lets it carry, so a malformed answer cannot read
// as a more definite one.
export const vaVerifyResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('VERIFIED'), provider_environment: environmentLabel }).strict(),
  z
    .object({
      status: z.literal('NOT_CONFIRMED'),
      not_confirmed_reason: z.enum(['PERSON_NOT_FOUND', 'NOT_TITLE_38', 'MORE_RESEARCH_REQUIRED']),
      provider_environment: environmentLabel,
    })
    .strict(),
  z
    .object({
      status: z.literal('UNAVAILABLE'),
      not_confirmed_reason: z.literal('ERROR').optional(),
      failure_class: z.enum(VA_CONFIRMATION_FAILURE_CLASSES),
      provider_environment: environmentLabel,
    })
    .strict(),
]);
export type VaVerifyResponse = z.infer<typeof vaVerifyResponseSchema>;

/** `environment` is the target the function called; omitted before it knows its target. */
export function toVaVerifyResponse(
  result: VeteranConfirmationResult,
  environment?: VaEnvironment,
): unknown {
  return {
    status: result.status,
    ...(result.notConfirmedReason !== undefined
      ? { not_confirmed_reason: result.notConfirmedReason }
      : {}),
    ...(result.failureClass !== undefined ? { failure_class: result.failureClass } : {}),
    ...(environment !== undefined ? { provider_environment: environment } : {}),
  };
}

/** Any answer not labelled with the `expected` environment is CONFIGURATION_INVALID. */
export function fromVaVerifyResponse(
  response: VaVerifyResponse,
  expected: VaEnvironment,
): VeteranConfirmationResult {
  if (response.provider_environment !== expected) {
    return { status: 'UNAVAILABLE', failureClass: 'CONFIGURATION_INVALID' };
  }
  if (response.status === 'VERIFIED') return { status: 'VERIFIED' };
  if (response.status === 'NOT_CONFIRMED') {
    return { status: 'NOT_CONFIRMED', notConfirmedReason: response.not_confirmed_reason };
  }
  return {
    status: 'UNAVAILABLE',
    ...(response.not_confirmed_reason !== undefined
      ? { notConfirmedReason: response.not_confirmed_reason }
      : {}),
    failureClass: response.failure_class,
  };
}
