/**
 * The VA verify function (VA_CONFIRMATION_FLOW W9 item 4; R21.6): the only code that reaches VA, run
 * outside the VPC. Its target, base URL and secret come only from its own settings.
 */

import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { z } from 'zod';
import {
  createVaConfirmationHttpAdapter,
  type FetchTransport,
  type VaConfirmationLogRecord,
} from '../identity/va-confirmation-http.js';
import {
  VA_CONFIRMATION_API_KEY_PATTERN,
  VA_CONFIRMATION_PRODUCTION_BASE_URL,
  VA_CONFIRMATION_SANDBOX_BASE_URL,
  type VaConfirmationFailureClass,
  type VaEnvironment,
  type VeteranConfirmationPort,
} from '../identity/va-confirmation.js';
import {
  assertVaProjectionApproved,
  VENDORED_VA_PROJECTION,
  type VaProjectionArtifact,
} from '../identity/va-projection-approval.js';
import { toVaVerifyResponse, vaVerifyRequestSchema } from '../identity/va-verify-relay.js';

/** Only STAGING deploys this function (W9 item 4); LOCAL `sandbox` calls VA directly. */
const VERIFY_ENVIRONMENT = 'STAGING';

/** A key stored by `put-secret-value` reaches a warm container within this long. */
export const VA_KEY_CACHE_TTL_MS = 5 * 60_000;

/** Whole secret read, retry included: with the 10 s VA call it fits the 15 s function timeout. */
export const VA_SECRET_READ_TIMEOUT_MS = 3_000;

const apiKey = z.string().regex(VA_CONFIRMATION_API_KEY_PATTERN);

/** Each VA environment's fixed base URL and the one secret property holding its key (D035 §5). */
const TARGETS = {
  SANDBOX: {
    baseUrl: VA_CONFIRMATION_SANDBOX_BASE_URL,
    secret: z
      .object({ SUAS_VA_CONFIRMATION_API_KEY: apiKey })
      .transform((v) => v.SUAS_VA_CONFIRMATION_API_KEY),
  },
  PRODUCTION: {
    baseUrl: VA_CONFIRMATION_PRODUCTION_BASE_URL,
    secret: z
      .object({ SUAS_VA_CONFIRMATION_PRODUCTION_API_KEY: apiKey })
      .transform((v) => v.SUAS_VA_CONFIRMATION_PRODUCTION_API_KEY),
  },
} as const satisfies Record<VaEnvironment, unknown>;

/** `SUAS_VA_CONFIRMATION_TARGET` is the environment in lower case; absent means the sandbox. */
function targetEnvironment(target: string | undefined): VaEnvironment | undefined {
  if (target === undefined || target === 'sandbox') return 'SANDBOX';
  return target === 'production' ? 'PRODUCTION' : undefined;
}

/** Content-free log lines only: D035 §13 telemetry, or why a call was refused. */
export type VaVerifyLogRecord =
  | ({ readonly msg: 'va_verify' } & VaConfirmationLogRecord)
  | { readonly msg: 'va_verify_refused'; readonly reason: string };

/** Test seams. Deployed, it reads the secret and calls VA over HTTPS. */
export interface VaVerifyDeps {
  /** `SUAS_ENV` of this function. */
  readonly environment: string | undefined;
  /** `SUAS_VA_CONFIRMATION_TARGET`: `sandbox` when absent, `production` (R21.6), else refused. */
  readonly target?: string | undefined;
  readonly readSecret: () => Promise<string | undefined>;
  readonly log: (record: VaVerifyLogRecord) => void;
  readonly transport?: FetchTransport;
  /** The projection and approval to check; the vendored copies unless a test passes others. */
  readonly projection?: VaProjectionArtifact;
  /** Clock for the key cache; `Date.now` when absent. */
  readonly now?: () => number;
}

function defaultDeps(): VaVerifyDeps {
  const secretId = process.env.SUAS_VA_CONFIRMATION_SECRET_ID;
  // A stalled attempt gives up early enough for one retry inside VA_SECRET_READ_TIMEOUT_MS.
  const client = new SecretsManagerClient({
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 500, requestTimeout: 1_000 },
  });
  return {
    environment: process.env.SUAS_ENV,
    target: process.env.SUAS_VA_CONFIRMATION_TARGET,
    log: (record) => console.info(JSON.stringify(record)),
    readSecret: async () => {
      if (secretId === undefined || secretId === '') return undefined;
      // Named, not defaulted: the role's read is conditioned on this stage (infra/lib/va-verify.ts).
      // A read that times out throws, and so is refused as not_configured like any failed read.
      const output = await client.send(
        new GetSecretValueCommand({ SecretId: secretId, VersionStage: 'AWSCURRENT' }),
        { abortSignal: AbortSignal.timeout(VA_SECRET_READ_TIMEOUT_MS) },
      );
      return output.SecretString;
    },
  };
}

const unavailable = (
  failureClass: VaConfirmationFailureClass,
  environment?: VaEnvironment,
): unknown => toVaVerifyResponse({ status: 'UNAVAILABLE', failureClass }, environment);

/** Builds a handler with its own per-container adapter (and so key) cache. */
export function createVaVerifyHandler(
  deps: VaVerifyDeps = defaultDeps(),
): (event: unknown) => Promise<unknown> {
  let adapter: VeteranConfirmationPort | undefined;
  let loadedAt = 0;
  const now = deps.now ?? Date.now;

  const refuse = (
    reason: string,
    failureClass: VaConfirmationFailureClass,
    environment?: VaEnvironment,
  ): unknown => {
    deps.log({ msg: 'va_verify_refused', reason });
    return unavailable(failureClass, environment);
  };

  const environment = targetEnvironment(deps.target);

  const loadAdapter = async (
    target: VaEnvironment,
  ): Promise<VeteranConfirmationPort | undefined> => {
    if (adapter !== undefined && now() - loadedAt < VA_KEY_CACHE_TTL_MS) return adapter;
    try {
      // Nothing is sent until the vendored projection is approved for this target (A27, D035 §7).
      assertVaProjectionApproved(deps.projection ?? VENDORED_VA_PROJECTION, target);
      const raw = await deps.readSecret();
      const parsed = TARGETS[target].secret.safeParse(
        raw === undefined ? undefined : JSON.parse(raw),
      );
      if (!parsed.success) return undefined;
      loadedAt = now();
      adapter = createVaConfirmationHttpAdapter({
        baseUrl: TARGETS[target].baseUrl,
        apiKey: parsed.data,
        environment: target,
        logger: (record) => deps.log({ msg: 'va_verify', ...record }),
        ...(deps.transport !== undefined ? { transport: deps.transport } : {}),
      });
      return adapter;
    } catch {
      return undefined;
    }
  };

  return async (event) => {
    if (deps.environment !== VERIFY_ENVIRONMENT) {
      return refuse('environment', 'CONFIGURATION_INVALID');
    }
    if (environment === undefined) return refuse('target', 'CONFIGURATION_INVALID');
    const label = environment;
    // Same check the API ran; nothing is sent for a body VA would refuse.
    const request = vaVerifyRequestSchema.safeParse(event);
    if (!request.success) return refuse('request', 'REQUEST_INVALID', label);
    // The API records the answer under the environment it names; only this target may answer it.
    if (request.data.provider_environment !== label) {
      return refuse('environment_mismatch', 'CONFIGURATION_INVALID', label);
    }
    // Until the real key is stored, nothing is sent and the answer is not an outage.
    const current = await loadAdapter(environment);
    if (current === undefined) return refuse('not_configured', 'CONFIGURATION_INVALID', label);
    try {
      const result = await current.confirm(request.data.projection);
      // A refused key may have been rotated: read the secret again next time.
      if (result.failureClass === 'AUTHENTICATION_REJECTED') adapter = undefined;
      return toVaVerifyResponse(result, label);
    } catch {
      // The adapter does not throw; if it did, settle as the store settles a throwing port.
      return unavailable('NETWORK_ERROR', label);
    }
  };
}

export const handler = createVaVerifyHandler();
