/**
 * Deployment settings read from CDK context (`-c key=value` or cdk.json), with the
 * values the user confirmed on 2026-11-05 as defaults. Nothing here is an account id,
 * ARN or secret: the account comes from CDK_DEFAULT_ACCOUNT at deploy time.
 */

import { execFileSync } from 'node:child_process';
import type { Node } from 'constructs';

/** Region of the Dns, Backend and Web stacks unless the `region` context says otherwise. */
export const DEFAULT_REGION = 'us-west-2';

/** Version of the AWS-published Lambda Web Adapter layer (pinned; override with context). */
const DEFAULT_WEB_ADAPTER_LAYER_VERSION = 30;

export interface EnvironmentConfig {
  /** Environment name used in stack and resource names. Only `staging` exists. */
  readonly name: 'staging';
  /** Region of the Dns, Backend and Web stacks. The CloudFront certificate is always us-east-1. */
  readonly region: string;
  /**
   * false: no hosted zone, certificates, custom domains or DNS records. The web runs on the
   * CloudFront domain and the API on its execute-api URL (region-restricted accounts).
   */
  readonly customDomains: boolean;
  /** The web origin the API allows when customDomains is false (the CloudFront URL). */
  readonly webOrigin: string | undefined;
  /** A us-east-1 CloudFront certificate made outside CloudFormation; replaces the WebCert stack. */
  readonly webCertificateArn: string | undefined;
  /** The `SUAS_ENV` class the Lambdas run as. */
  readonly suasEnv: 'STAGING';
  readonly rootDomain: string;
  readonly webHostname: string;
  readonly apiHostname: string;
  readonly safetyCopyMode: 'placeholder_test_only' | 'approved';
  /** Tenant that new sign-ups join (SUAS_BROWSER_TENANT_ID); a plain UUID, not a secret. */
  readonly browserTenantId: string;
  readonly webAdapterLayerVersion: number;
  /** AZ names to pin; empty means the stack picks the first two with Fn::GetAZs (no lookup). */
  readonly availabilityZones: readonly string[];
  readonly buildCommit: string;
  readonly buildTimestamp: string;
  /**
   * VA confirmation through the outside-VPC verify function (VA_CONFIRMATION_FLOW W9 item 4).
   * Off by default: the API keeps SUAS_VA_CONFIRMATION_MODE=disabled and no verify function exists.
   */
  readonly vaSandbox: boolean;
  /**
   * R21.6 (SUAS-specs 0.14.0): the verify function targets VA production with its own secret, and
   * the API runs SUAS_VA_CONFIRMATION_MODE=production. Needs earlyAccess; exclusive with vaSandbox.
   */
  readonly vaProduction: boolean;
  /**
   * R16.1 (released in SUAS-specs 0.11.0), R21.2 (SUAS-specs 0.14.0): `-c earlyAccess=true` sets
   * SUAS_EARLY_ACCESS=enabled, throttles the sign-in routes and sets the early-access values.
   * Off by default: no SUAS_EARLY_ACCESS, no route throttle, and the synthetic STAGING values.
   */
  readonly earlyAccess: boolean;
  /**
   * R16.2 (released in SUAS-specs 0.11.0) / owner review on #363, R21.2: the challenge-route
   * throttle used with earlyAccess, from `earlyAccessThrottleRate` (rps, default 2) and
   * `earlyAccessThrottleBurst` (5).
   */
  readonly earlyAccessThrottle: { readonly rateLimit: number; readonly burstLimit: number };
  /** Model inference through the outside-VPC relay (R17.1/R17.3, released in 0.11.0). */
  readonly modelInference: ModelInferenceConfig;
  /**
   * R18.7 (released in SUAS-specs 0.11.0): helper-side chat assistance on the API.
   * Off by default; needs modelInference=bedrock, since it uses the same relay and model.
   */
  readonly chatAssist: boolean;
  /**
   * R22.3 (SUAS-specs 0.15.0): the Intake Assistant proposes a needed-by date. Off by default;
   * needs modelInference=bedrock. Turn on only after a recorded Bedrock eval meets the R22.3 gate.
   */
  readonly intakeNeededBy: boolean;
  /**
   * R22.17 (SUAS-specs 0.21.0): the rule-based needed-by reader on the API. Off by default; it uses
   * no model, so it needs no modelInference. Turn on only after the R22.3 gate is met with it on.
   */
  readonly intakeNeededByReader: boolean;
  /**
   * R23.8: `true` sends the web CSP as Content-Security-Policy. Off by default, so it ships as
   * Content-Security-Policy-Report-Only until a clean e2e run against the built app.
   */
  readonly webCspEnforce: boolean;
}

/** `disabled` builds nothing; `bedrock` builds the relay and guardrail for one base model. */
export type ModelInferenceConfig =
  { readonly mode: 'disabled' } | { readonly mode: 'bedrock'; readonly modelId: string };

/**
 * R17.x (contributor's call, D-064): the exact on-demand Bedrock base model ids the relay may
 * invoke in the stack's region. An allowlist, so no profile, other model or case variant gets in.
 */
export const ALLOWED_BEDROCK_MODEL_IDS: readonly string[] = ['qwen.qwen3-32b-v1:0'];

function text(node: Node, key: string): string | undefined {
  const value: unknown = node.tryGetContext(key);
  if (value === undefined || value === null || value === '') return undefined;
  return String(value);
}

function git(args: string[]): string | undefined {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

function hostnameWithin(root: string, key: string, value: string): string {
  const ok = value === root || value.endsWith(`.${root}`);
  if (!ok || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(value)) {
    throw new Error(
      `Context "${key}" must be a host name inside ${root} (the hosted zone this app owns); got "${value}".`,
    );
  }
  return value;
}

function positiveInteger(node: Node, key: string, fallback: number): number {
  const raw = text(node, key);
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`Context "${key}" must be a positive integer; got "${raw}".`);
  }
  return Number(raw);
}

function trueOrFalse(node: Node, key: string, fallback: 'true' | 'false'): boolean {
  const value = text(node, key) ?? fallback;
  if (value !== 'true' && value !== 'false') {
    throw new Error(`Context "${key}" must be true or false.`);
  }
  return value === 'true';
}

/** An exact https origin, as the API's CORS allowlist needs it: no path, query or trailing slash. */
function httpsOrigin(key: string, value: string): string {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (url?.protocol !== 'https:' || url.origin !== value) {
    throw new Error(
      `Context "${key}" must be an https origin with no path, like https://d111.cloudfront.net; got "${value}".`,
    );
  }
  return value;
}

export function loadEnvironmentConfig(node: Node): EnvironmentConfig {
  const region = text(node, 'region') ?? DEFAULT_REGION;
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) {
    throw new Error(`Context "region" must be an AWS region name like us-east-2; got "${region}".`);
  }

  const customDomains = trueOrFalse(node, 'customDomains', 'true');
  const webOriginText = text(node, 'webOrigin');
  if (webOriginText !== undefined && customDomains) {
    throw new Error(
      'Context "webOrigin" is only for customDomains=false; with custom domains the API allows https://<webHostname>.',
    );
  }
  const webOrigin =
    webOriginText === undefined ? undefined : httpsOrigin('webOrigin', webOriginText);
  const webCertificateArn = text(node, 'webCertificateArn');
  if (webCertificateArn !== undefined) {
    if (!customDomains) {
      throw new Error('Context "webCertificateArn" needs customDomains=true.');
    }
    // CloudFront only accepts certificates from us-east-1.
    if (!/^arn:aws:acm:us-east-1:\d{12}:certificate\/[0-9a-f-]+$/.test(webCertificateArn)) {
      throw new Error(
        `Context "webCertificateArn" must be an ACM certificate ARN in us-east-1; got "${webCertificateArn}".`,
      );
    }
  }

  const rootDomain = text(node, 'rootDomain') ?? 'suasqrf.com';
  const webHostname = hostnameWithin(
    rootDomain,
    'webHostname',
    text(node, 'webHostname') ?? 'staging.suasqrf.com',
  );
  const apiHostname = hostnameWithin(
    rootDomain,
    'apiHostname',
    text(node, 'apiHostname') ?? 'api.staging.suasqrf.com',
  );

  const modelInference = modelInferenceConfig(node);
  const chatAssist = trueOrFalse(node, 'chatAssist', 'false');
  if (chatAssist && modelInference.mode !== 'bedrock') {
    throw new Error(
      'Context "chatAssist=true" needs modelInference=bedrock: the API refuses chat assist without the inference relay (R18.7, released in SUAS-specs 0.11.0).',
    );
  }
  const intakeNeededBy = trueOrFalse(node, 'intakeNeededBy', 'false');
  if (intakeNeededBy && modelInference.mode !== 'bedrock') {
    throw new Error(
      'Context "intakeNeededBy=true" needs modelInference=bedrock: the API refuses needed-by extraction without the inference relay (R22.3, released in SUAS-specs 0.15.0).',
    );
  }
  const intakeNeededByReader = trueOrFalse(node, 'intakeNeededByReader', 'false');
  const webCspEnforce = trueOrFalse(node, 'webCspEnforce', 'false');

  const tenant = text(node, 'browserTenantId') ?? '00000000-0000-4000-8000-000000000001';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenant)) {
    throw new Error('Context "browserTenantId" must be a UUID.');
  }

  const layerVersion = Number(
    text(node, 'webAdapterLayerVersion') ?? DEFAULT_WEB_ADAPTER_LAYER_VERSION,
  );
  if (!Number.isInteger(layerVersion) || layerVersion < 1) {
    throw new Error('Context "webAdapterLayerVersion" must be a positive integer.');
  }

  const zones = (text(node, 'availabilityZones') ?? '')
    .split(',')
    .map((zone) => zone.trim())
    .filter((zone) => zone !== '');
  if (zones.length > 0 && (zones.length < 2 || zones.some((zone) => !zone.startsWith(region)))) {
    throw new Error(`Context "availabilityZones" must list at least two ${region} zones.`);
  }

  const vaSandbox = trueOrFalse(node, 'vaSandbox', 'false');
  refuseRenamedContext(node);
  const earlyAccess = trueOrFalse(node, 'earlyAccess', 'false');
  const vaProduction = trueOrFalse(node, 'vaProduction', 'false');
  if (vaSandbox && vaProduction) {
    throw new Error(
      'Context "vaSandbox" and "vaProduction" cannot both be true: one verify function serves one VA target (R21.6).',
    );
  }
  if (vaProduction && !earlyAccess) {
    throw new Error(
      'Context "vaProduction=true" needs earlyAccess=true: the API allows VA production only on early-access STAGING (R21.6).',
    );
  }
  const earlyAccessThrottle = {
    rateLimit: positiveInteger(node, 'earlyAccessThrottleRate', 2),
    burstLimit: positiveInteger(node, 'earlyAccessThrottleBurst', 5),
  };
  // R21.6 (SUAS-specs 0.14.0): early-access STAGING refuses SUAS_VA_CONFIRMATION_MODE=sandbox.
  if (earlyAccess && vaSandbox) {
    throw new Error(
      'Context "vaSandbox=true" is refused with earlyAccess=true: early-access STAGING refuses the VA sandbox (R21.6, SUAS-specs 0.14.0).',
    );
  }
  const safety = safetyCopyMode(node, earlyAccess);

  return {
    name: 'staging',
    region,
    customDomains,
    webOrigin,
    webCertificateArn,
    suasEnv: 'STAGING',
    rootDomain,
    webHostname,
    apiHostname,
    safetyCopyMode: safety,
    browserTenantId: tenant,
    webAdapterLayerVersion: layerVersion,
    availabilityZones: zones,
    // Stamped at build time (ENVIRONMENT.md §8). The commit date, not "now", keeps the
    // synthesized template identical between runs of the same commit.
    buildCommit:
      text(node, 'buildCommit') ??
      process.env.SUAS_BUILD_COMMIT ??
      git(['rev-parse', 'HEAD']) ??
      'unknown',
    buildTimestamp:
      text(node, 'buildTimestamp') ??
      process.env.SUAS_BUILD_TIMESTAMP ??
      git(['show', '-s', '--format=%cI', 'HEAD']) ??
      'unknown',
    vaSandbox,
    vaProduction,
    earlyAccess,
    earlyAccessThrottle,
    modelInference,
    chatAssist,
    intakeNeededBy,
    intakeNeededByReader,
    webCspEnforce,
  };
}

/**
 * R21.9(d) (SUAS-specs 0.14.0): early access defaults to the approved crisis copy and refuses the
 * placeholder, since real users must see real crisis destinations.
 */
function safetyCopyMode(node: Node, earlyAccess: boolean): EnvironmentConfig['safetyCopyMode'] {
  const safety =
    text(node, 'safetyCopyMode') ?? (earlyAccess ? 'approved' : 'placeholder_test_only');
  if (safety !== 'placeholder_test_only' && safety !== 'approved') {
    throw new Error('Context "safetyCopyMode" must be placeholder_test_only or approved.');
  }
  if (earlyAccess && safety !== 'approved') {
    throw new Error(
      'Context "safetyCopyMode=placeholder_test_only" is refused with earlyAccess=true: real users must see the approved crisis copy (R21.9, SUAS-specs 0.14.0).',
    );
  }
  return safety;
}

/** R21.2 (SUAS-specs 0.14.0): the public demo context keys, renamed with no alias. */
const RENAMED_CONTEXT_KEYS = [
  ['publicDemo', 'earlyAccess'],
  ['publicDemoThrottleRate', 'earlyAccessThrottleRate'],
  ['publicDemoThrottleBurst', 'earlyAccessThrottleBurst'],
] as const;

function refuseRenamedContext(node: Node): void {
  for (const [oldKey, newKey] of RENAMED_CONTEXT_KEYS) {
    if (node.tryGetContext(oldKey) !== undefined) {
      throw new Error(
        `Context "${oldKey}" is refused: it was renamed "${newKey}" (R21.2, SUAS-specs 0.14.0), with no alias.`,
      );
    }
  }
}

/**
 * R17.1/R17.2 (released in 0.11.0): inference stays off unless
 * `modelInference=bedrock` names an on-demand base model id. A model id alone never turns it on.
 */
function modelInferenceConfig(node: Node): ModelInferenceConfig {
  if (text(node, 'allowPlaceholderModel') !== undefined) {
    throw new Error(
      'Context "allowPlaceholderModel" is refused: it selects no model and marks no template deployable.',
    );
  }
  const mode = text(node, 'modelInference') ?? 'disabled';
  const modelId = text(node, 'bedrockModelId');
  if (mode === 'disabled') {
    if (modelId !== undefined) {
      throw new Error(
        'Context "bedrockModelId" needs modelInference=bedrock (R17.1, released in 0.11.0).',
      );
    }
    return { mode };
  }
  if (mode !== 'bedrock') {
    throw new Error('Context "modelInference" must be disabled or bedrock.');
  }
  if (modelId === undefined || !ALLOWED_BEDROCK_MODEL_IDS.includes(modelId)) {
    throw new Error(
      `Context "bedrockModelId" must be one of the allowed on-demand Bedrock base model ids (${ALLOWED_BEDROCK_MODEL_IDS.join(', ')}); got "${modelId ?? ''}".`,
    );
  }
  return { mode, modelId };
}

/** Stack env: region from context, account taken from the CLI at deploy time (never committed). */
export function stackEnv(config: EnvironmentConfig): {
  account: string | undefined;
  region: string;
} {
  return { account: process.env.CDK_DEFAULT_ACCOUNT, region: config.region };
}
