/**
 * Veteran self status projection.
 *
 * Spec citations:
 * - SUAS-specs APIS.md §2.1 (`GET /veterans/me`)
 * - SUAS-specs API.md §2 / §4 (session; server-derived tenant/actor)
 * - SUAS-specs PRIVACY.md (minimum necessary; self-profile only)
 * - SUAS-specs MVP_REFERENCE.md §5–§7 (category cards + QRF truthfulness)
 * - SUAS-specs AUTH.md §2 (enrolled contact channels)
 * - V1_PROJECT_PLAN.md §2.1 / §4.3 F1 (county)
 * - suas-specs #72 R9.1: VA Veteran Confirmation and the D-016 self-attestation fallback;
 *   D035_VA_CONFIRMATION_ADAPTER.md §9, §11, §12
 * - SUAS-specs 0.22.0 R23.10 (`va_available`, `licence_available`; VA_CONFIRMATION_FLOW.md §4.4)
 *
 * The county and confirmation routes are open to any signed-in person: a person who is
 * not confirmed can still set a county and help others.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { principalListed } from '../../auth/staging-access.js';
import type { VaProductionPrincipal } from '../../config/schema.js';
import type { RouteContext } from '../route-context.js';
import { authenticate, authenticateForVaConfirmation } from '../authenticate.js';
import { readIdempotencyKey } from '../idempotency-header.js';
import { ResourceNotVisibleError } from '../../authz/index.js';
import { findCurrentCase } from '../../coordination/index.js';
import { commandScope, fingerprintRequest } from '../../idempotency/fingerprint.js';
import { runIdempotentCommand } from '../../idempotency/run.js';
import {
  changeUserCounty,
  changeUserDisplayName,
  confirmVeteranStatus,
  displayNameMatches,
  isVaVerified,
  readVeteranConfirmation,
  selfAttestVeteranStatus,
  VA_NOTICE_V2,
  vaConfirmationRequestSchema,
  VaNameMismatchError,
  VaNoticeVersionRequiredError,
  VeteranConfirmationRevokedError,
  VeteranConfirmationUnavailableError,
  type FingerprintKeyring,
  type VaConfirmationProjection,
  type VeteranConfirmationPort,
  type VeteranConfirmationStanding,
} from '../../identity/index.js';
import { SERVICE_COUNTIES } from '../../identity/counties.js';
import { findUserById } from '../../identity/users.js';
import {
  assertDisplayNameChangeAllowed,
  type VaProductionLimits,
} from '../../identity/va-confirmation-store.js';
import { API_PREFIX } from '../../release/pins.js';
import { CATEGORY_CARDS } from '../../ui/categories.js';
import { presentQrfState } from '../../ui/qrf.js';
import { readActiveQrf } from '../../ui/read.js';

export interface VeteranRouteDeps extends RouteContext {
  /** Undefined when VA confirmation is disabled; the confirm route then answers 503. */
  readonly veteranConfirmation?: VeteranConfirmationPort;
  /** `SUAS_FINGERPRINT_KEY`; startup requires it whenever VA confirmation is on. */
  readonly fingerprintKeys: FingerprintKeyring | undefined;
  /** `SUAS_VA_CONFIRMATION_DAILY_CAP` and `_ACCOUNT_DAILY_CAP`, applied in `production` mode. */
  readonly vaProductionLimits: VaProductionLimits;
  /** `SUAS_VA_PRODUCTION_ALLOWLIST`: the only accounts `production` mode serves. */
  readonly vaProductionAllowlist: readonly VaProductionPrincipal[];
  /** False when `SUAS_LICENCE_READER_MODE=disabled` (R23.10 `licence_available`). */
  readonly licenceAvailable: boolean;
}

const countyBody = z.object({ county: z.enum(SERVICE_COUNTIES) });
// Only length and emptiness are validated. The format hint ("First name and last
// initial, like Marcus T.") is guidance shown by the client.
const profileBody = z.object({ display_name: z.string().trim().min(1).max(40) });
/** Self-attestation takes no fields; an absent body is the same as `{}`. */
const selfAttestBody = z.object({}).strict();

/** The confirm result; never any projection value. */
function confirmationResult(standing: VeteranConfirmationStanding | undefined) {
  return {
    status: standing?.status ?? 'NOT_STARTED',
    not_confirmed_reason: standing?.notConfirmedReason ?? null,
    verified_at: standing?.verifiedAt?.toISOString() ?? null,
    failure_class: standing?.failureClass ?? null,
  };
}

function publicIdVerification(standing: VeteranConfirmationStanding | undefined) {
  return { method: standing?.method ?? 'VA_VETERAN_STATUS', ...confirmationResult(standing) };
}

/** 400 naming only the fields that failed, so no submitted value is echoed. */
class VeteranConfirmationInputError extends Error {
  readonly code = 'VALIDATION_FAILED';
  readonly httpStatus = 400;

  constructor(fields: readonly string[]) {
    super(`Check these fields: ${fields.join(', ')}.`);
    this.name = 'VeteranConfirmationInputError';
  }
}

/** The notice version is checked first: details are sent only after the current notice. */
function parseConfirmBody(body: unknown): {
  projection: VaConfirmationProjection;
  noticeVersion: string;
} {
  const record = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (record.noticeVersion !== VA_NOTICE_V2) throw new VaNoticeVersionRequiredError();
  const parsed = vaConfirmationRequestSchema.safeParse(record);
  if (parsed.success) return parsed.data;
  const fields = parsed.error.issues.flatMap((issue) =>
    issue.code === 'unrecognized_keys' ? ['unknown fields'] : [issue.path.join('.') || 'body'],
  );
  throw new VeteranConfirmationInputError([...new Set(fields)]);
}

/**
 * R23.10: the VA port and keyring when the confirm route may ask VA for this person; undefined
 * when VA confirmation is disabled, the keyring is missing, or production has not listed them.
 */
function usableVa(
  deps: VeteranRouteDeps,
  principal: { tenantId: string; userId: string },
): { port: VeteranConfirmationPort; keyring: FingerprintKeyring } | undefined {
  const port = deps.veteranConfirmation;
  const keyring = deps.fingerprintKeys;
  if (port === undefined || keyring === undefined) return undefined;
  const listed =
    port.providerEnvironment !== 'PRODUCTION' ||
    principalListed(deps.vaProductionAllowlist, principal);
  return listed ? { port, keyring } : undefined;
}

export function registerVeteranRoutes(app: FastifyInstance, deps: VeteranRouteDeps): void {
  app.get(`${API_PREFIX}/veterans/me`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const user = await findUserById(deps.pool, context.tenantId, context.userId);
    if (user === undefined) throw new ResourceNotVisibleError();

    const confirmation = await readVeteranConfirmation(deps.pool, context.tenantId, context.userId);
    const openCase = await findCurrentCase(deps.pool, context.tenantId, context.userId);
    const activeQrf = await readActiveQrf(deps.pool, context.tenantId, context.userId);

    return {
      user_id: user.userId,
      status: user.status,
      enrolled_channels: {
        email: user.email !== undefined,
        phone: user.phone !== undefined,
      },
      county: user.county ?? null,
      display_name: user.displayName ?? null,
      is_admin: context.isSuasAdmin,
      id_verification: publicIdVerification(confirmation),
      va_available: usableVa(deps, context) !== undefined,
      licence_available: deps.licenceAvailable,
      open_case:
        openCase === undefined
          ? null
          : {
              case_id: openCase.caseId,
              status: openCase.status,
              priority_signal_level: openCase.prioritySignalLevel ?? null,
            },
      active_qrf:
        activeQrf === undefined
          ? null
          : (() => {
              const presentation = presentQrfState(activeQrf.facts);
              return {
                service_request_id: activeQrf.serviceRequestId,
                category: activeQrf.category,
                state: presentation.state,
                headline: presentation.headline,
                cancellable: presentation.cancellable,
              };
            })(),
      categories: CATEGORY_CARDS.map((card) => ({
        label: card.label,
        disposition: card.disposition,
        category: card.category ?? null,
        note: card.note ?? null,
      })),
    };
  });

  app.put(`${API_PREFIX}/veterans/me/county`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const body = countyBody.parse(request.body);
    const user = await changeUserCounty(deps.pool, {
      tenantId: context.tenantId,
      userId: context.userId,
      county: body.county,
      correlationId: String(request.id),
    });
    if (user === undefined) throw new ResourceNotVisibleError();
    return { county: user.county ?? null };
  });

  /** Signed-in only: a person can set a name before confirming Veteran status. */
  app.put(`${API_PREFIX}/veterans/me/profile`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    const body = profileBody.parse(request.body);
    // Security review of R21.6: a name checked against VA production stays fixed, so the account
    // cannot be renamed to confirm as someone else. Checked under the VA attempt's person lock.
    const user = await changeUserDisplayName(deps.pool, {
      before: (tx) =>
        assertDisplayNameChangeAllowed(tx, context.tenantId, context.userId, body.display_name),
      tenantId: context.tenantId,
      userId: context.userId,
      displayName: body.display_name,
      correlationId: String(request.id),
    });
    if (user === undefined) throw new ResourceNotVisibleError();
    return { display_name: user.displayName ?? null };
  });

  /**
   * One VA Veteran Confirmation attempt (R9.1). A VA VERIFIED standing returns as is and a
   * REVOKED one is refused, with no VA call and no attempt. The typed name must match the
   * account name first (409 VA_NAME_MISMATCH, not counted). The attempt row is the
   * idempotency record and keeps only the bounded result and keyed hashes.
   */
  app.post(`${API_PREFIX}/veterans/me/verification/va/confirm`, async (request) => {
    // Every mode keeps the R16.5(a) fixture gate except production (R21.6), which serves only its
    // allowlist until a possession factor exists and answers anyone else as if VA were off.
    const production = deps.veteranConfirmation?.providerEnvironment === 'PRODUCTION';
    const context = production
      ? await authenticate(deps.pool, deps.sessionSecret, request)
      : await authenticateForVaConfirmation(deps.pool, deps.sessionSecret, request);
    const va = usableVa(deps, context);
    if (va === undefined) throw new VeteranConfirmationUnavailableError();
    const { port, keyring } = va;
    const { projection, noticeVersion } = parseConfirmBody(request.body);
    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);

    const current = await readVeteranConfirmation(deps.pool, context.tenantId, context.userId);
    if (current?.status === 'REVOKED') throw new VeteranConfirmationRevokedError();
    if (isVaVerified(current)) return confirmationResult(current);

    const user = await findUserById(deps.pool, context.tenantId, context.userId);
    if (user === undefined) throw new ResourceNotVisibleError();
    if (!displayNameMatches(user.displayName, projection)) throw new VaNameMismatchError();

    const standing = await confirmVeteranStatus(deps.pool, keyring, (sent) => port.confirm(sent), {
      tenantId: context.tenantId,
      userId: context.userId,
      projection,
      noticeVersion,
      idempotencyKey,
      providerEnvironment: port.providerEnvironment,
      ...(production
        ? {
            productionLimits: {
              ...deps.vaProductionLimits,
              // Tenant id only, for the operator's log-metric alarms.
              onTenantBudget: (state: 'NEAR' | 'REACHED') => {
                request.log.warn(
                  { tenant_id: context.tenantId },
                  state === 'NEAR'
                    ? 'va_production_tenant_cap_near'
                    : 'va_production_tenant_cap_reached',
                );
              },
            },
          }
        : {}),
      correlationId: String(request.id),
    });
    return confirmationResult(standing);
  });

  /**
   * D-016 self-attestation, the fallback VA never blocks (R9.1 D1). Works whatever the VA
   * mode, with no attempt limit; a REVOKED standing is refused and a VERIFIED one returned.
   */
  app.post(`${API_PREFIX}/veterans/me/verification/commands/self-attest`, async (request) => {
    const context = await authenticate(deps.pool, deps.sessionSecret, request);
    selfAttestBody.parse(request.body ?? {});
    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
    const run = await runIdempotentCommand(
      deps.pool,
      {
        tenantId: context.tenantId,
        commandScope: commandScope({
          command: 'POST /veterans/me/verification/commands/self-attest',
          aggregateType: 'User',
          aggregateId: context.userId,
          actorId: context.userId,
        }),
        idempotencyKey,
        requestFingerprint: fingerprintRequest({ actor_id: context.userId }),
      },
      async (tx) => {
        const { verificationId, standing } = await selfAttestVeteranStatus(tx, {
          tenantId: context.tenantId,
          userId: context.userId,
          correlationId: String(request.id),
        });
        return {
          result: publicIdVerification(standing),
          ...(verificationId !== undefined
            ? { aggregateType: 'VeteranVerification', aggregateId: verificationId }
            : {}),
        };
      },
    );
    return run.result;
  });
}
