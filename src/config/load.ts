/**
 * Fail-closed configuration loading.
 *
 * Spec citations:
 * - SUAS-specs ENVIRONMENT.md §5 "Startup validation" — validation runs in tests
 *   and at runtime startup, and fails closed.
 * - SUAS-specs ENVIRONMENT.md §6 "Secret classes" — secret values are never
 *   written to logs or error output.
 */

import type { ZodError } from 'zod';
import { renamedSettingIssues, suasConfigSchema, type SuasConfig } from './schema.js';

/** Raised when configuration is invalid. Startup must not continue past this. */
export class ConfigurationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      `SUAS configuration is invalid; startup refused (SUAS-specs ENVIRONMENT.md §5).\n` +
        issues.map((issue) => `  - ${issue}`).join('\n'),
    );
    this.name = 'ConfigurationError';
    this.issues = issues;
  }
}

export type ConfigSource = Record<string, string | undefined>;

/**
 * Validate a configuration source and return the typed configuration object.
 * Throws {@link ConfigurationError} listing every violated invariant.
 */
export function loadConfig(source: ConfigSource): SuasConfig {
  const result = tryLoadConfig(source);
  if (!result.ok) {
    throw new ConfigurationError(result.issues);
  }
  return result.config;
}

/** Non-throwing variant, for surfaces that need to report rather than crash. */
export function tryLoadConfig(
  source: ConfigSource,
): { ok: true; config: SuasConfig } | { ok: false; issues: readonly string[] } {
  const renamed = renamedSettingIssues(source);
  const result = suasConfigSchema.safeParse(source);
  if (result.success && renamed.length === 0) return { ok: true, config: result.data };
  return { ok: false, issues: [...renamed, ...(result.success ? [] : formatIssues(result.error))] };
}

function formatIssues(error: ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.join('.');
    return path === '' ? issue.message : `${path}: ${issue.message}`;
  });
}

/**
 * Redacted configuration summary safe for logs, build-info surfaces, and
 * screenshots. ENVIRONMENT.md §6 forbids writing secret values anywhere; §8
 * allows showing provenance without secrets or veteran PII.
 */
export function describeConfig(config: SuasConfig): Record<string, string | number | boolean> {
  return {
    environment: config.environment,
    spec_version: config.specVersion,
    release_manifest: config.releaseManifest,
    allow_real_external_effects: config.allowRealExternalEffects,
    database_configured: config.database.url !== undefined,
    database_pool_max: config.database.poolMax,
    migrations_mode: config.database.migrationsMode,
    session_secret_configured: config.sessionSecret !== undefined,
    va_sandbox_oauth_enabled: config.vaSandboxOAuth.enabled,
    email_mode: config.notifications.email,
    sms_mode: config.notifications.sms,
    resend_api_key_configured: config.notifications.resendApiKey !== undefined,
    email_from_configured: config.notifications.emailFrom !== undefined,
    email_relay_configured: config.notifications.relayFunction !== undefined,
    aws_region_configured: config.aws.region !== undefined,
    model_inference_mode: config.modelInference.mode,
    bedrock_model_configured: config.modelInference.bedrockModelId !== undefined,
    model_inference_relay_configured: config.modelInference.relayFunction !== undefined,
    bedrock_guardrail_configured: config.modelInference.guardrailId !== undefined,
    object_storage_mode: config.objectStorage.mode,
    chat_push_mode: config.chatPush.mode,
    chat_assist_mode: config.chatAssist.mode,
    intake_needed_by_extraction: config.intake.neededByExtraction,
    intake_needed_by_reader: config.intake.neededByReader,
    id_verification_mode: config.idVerification.mode,
    va_confirmation_mode: config.vaConfirmation.mode,
    va_confirmation_api_key_configured: config.vaConfirmation.apiKey !== undefined,
    va_confirmation_relay_configured: config.vaConfirmation.relayFunction !== undefined,
    licence_reader_mode: config.licenceReader.mode,
    scry_base_url_configured: config.licenceReader.scryBaseUrl !== undefined,
    scry_api_token_configured: config.licenceReader.scryApiToken !== undefined,
    licence_synthetic_iin: config.licenceReader.syntheticIin ?? 'none',
    fingerprint_key_id: config.fingerprintKeys?.current.id ?? 'none',
    fingerprint_previous_key_id: config.fingerprintKeys?.previous?.id ?? 'none',
    public_sign_up: config.publicSignUp,
    early_access: config.earlyAccess,
    staging_auth_email_count: config.stagingAuthEmails.length,
    staging_fixture_principal_count: config.stagingFixturePrincipals.length,
    transportation_adapter_mode: config.adapters.transportation,
    shelter_adapter_mode: config.adapters.shelter,
    food_adapter_mode: config.adapters.food,
    peer_support_adapter_mode: config.adapters.peerSupport,
    uber_guest_rides_configured:
      config.adapters.uberGuestRides.clientId !== undefined &&
      config.adapters.uberGuestRides.clientSecret !== undefined &&
      config.adapters.uberGuestRides.tokenUrl !== undefined &&
      config.adapters.uberGuestRides.apiBaseUrl !== undefined,
    support_signal_mode: config.supportSignalMode,
    safety_copy_mode: config.safetyCopyMode,
    sensitive_aggregate_reporting: config.sensitiveAggregateReporting,
  };
}
