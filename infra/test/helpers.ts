import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { readRuntimeSecrets } from '../../src/aws/runtime-secrets.js';
import type { ConfigSource } from '../../src/config/index.js';
import type { DnsStack } from '../lib/dns-stack.js';
import { createStagingApp, type StagingStacks } from '../lib/staging.js';
import type { WebCertStack } from '../lib/web-cert-stack.js';

/** The default (custom-domain) layout, where every stack exists. */
type AllStacks = StagingStacks & { readonly dns: DnsStack; readonly webCert: WebCertStack };

export interface Synthesized {
  readonly stacks: AllStacks;
  readonly dns: Template;
  readonly webCert: Template;
  readonly backend: Template;
  readonly web: Template;
}

/**
 * Synthesizes the staging app in memory. Offline: no lookups, no credentials. For contexts
 * that drop the Dns or WebCert stack, call createStagingApp directly.
 */
export function synthesize(context: Record<string, string> = {}): Synthesized {
  const app = new App({ context });
  const { dns, webCert, ...rest } = createStagingApp(app);
  if (dns === undefined || webCert === undefined) {
    throw new Error('synthesize() expects the Dns and WebCert stacks; this context drops one.');
  }
  const stacks: AllStacks = { ...rest, dns, webCert };
  return {
    stacks,
    dns: Template.fromStack(stacks.dns),
    webCert: Template.fromStack(stacks.webCert),
    backend: Template.fromStack(stacks.backend),
    web: Template.fromStack(stacks.web),
  };
}

type Json = unknown;

/** What the validator sees for each SSM parameter, by parameter name. No real address. */
export const SAMPLE_SSM_VALUES: Record<string, string> = {
  '/suas/staging/fixture-registry':
    '00000000-0000-4000-8000-000000000001:11111111-1111-4111-8111-111111111111',
  '/suas/staging/fixture-mailbox': 'fixture-mailbox@example.com',
  '/suas/staging/email-from': 'SUAS Staging <staging@example.com>',
};

/**
 * Turns a template property into the string the Lambda would see, so the real
 * configuration validator can run on it. References become stable fake values, shaped like
 * the real ones where the validator checks the shape.
 */
export function resolveForValidation(
  value: Json,
  resources: Record<string, { Type: string }>,
): string {
  if (typeof value === 'string') return value;
  const node = value as Record<string, Json>;
  if ('Ref' in node) {
    const logicalId = String(node.Ref);
    if (logicalId === 'AWS::URLSuffix') return 'amazonaws.com';
    const type = resources[logicalId]?.Type;
    const ssmName = (resources[logicalId] as { Default?: string } | undefined)?.Default;
    if (type === 'AWS::ApiGatewayV2::Api') return 'abc123def4';
    if (type === 'AWS::S3::Bucket') return 'suas-staging-assets-example';
    // A template parameter resolved from SSM at deploy (pass Parameters in with the resources).
    if (type === 'AWS::SSM::Parameter::Value<String>') {
      const sample = SAMPLE_SSM_VALUES[String(ssmName)];
      if (sample === undefined) throw new Error(`No sample value for SSM parameter ${ssmName}.`);
      return sample;
    }
    return logicalId.toLowerCase();
  }
  if ('Fn::GetAtt' in node) {
    const [logicalId, attribute] = node['Fn::GetAtt'] as [string, string];
    // Guardrail ids are lower-case letters and digits; a version is a number.
    if (resources[logicalId]?.Type === 'AWS::Bedrock::Guardrail' && attribute === 'GuardrailId') {
      return 'abc123guardrail';
    }
    if (resources[logicalId]?.Type === 'AWS::Bedrock::GuardrailVersion') return '1';
    return `${logicalId.toLowerCase()}.example.invalid`;
  }
  if ('Fn::Join' in node) {
    const [sep, parts] = node['Fn::Join'] as [string, Json[]];
    const secretRef = parts[1] as Record<string, Json> | undefined;
    if (
      parts.length === 3 &&
      parts[0] === '{{resolve:secretsmanager:' &&
      parts[2] === ':SecretString:::}}' &&
      secretRef !== undefined &&
      'Ref' in secretRef
    ) {
      // A whole generated secret: 64 letters and digits, distinct per secret, like the real one.
      const seed = String(secretRef.Ref).replace(/[^A-Za-z0-9]/g, '');
      return seed.repeat(Math.ceil(64 / seed.length)).slice(0, 64);
    }
    return parts.map((part) => resolveForValidation(part, resources)).join(sep);
  }
  throw new Error(`Unhandled intrinsic: ${JSON.stringify(value)}`);
}

/**
 * A function's environment as the application loads it on AWS (R21.9): each value resolved, then
 * its `*_SECRET_ID` secrets read through the real loader from sample values. A database secret
 * gets a login; any other gets 64 letters and digits, distinct per secret like the real ones.
 */
export async function validationEnv(
  variables: Record<string, unknown>,
  resources: Record<string, { Type: string }>,
): Promise<ConfigSource> {
  const env = Object.fromEntries(
    Object.entries(variables).map(([k, v]) => [k, resolveForValidation(v, resources)]),
  );
  const sample = (secretId: string): string => {
    if (secretId === env.SUAS_DATABASE_SECRET_ID) {
      return JSON.stringify({ username: 'suas_app', password: 'sample-password' });
    }
    const seed = secretId.replace(/[^A-Za-z0-9]/g, '');
    return seed.repeat(Math.ceil(64 / seed.length)).slice(0, 64);
  };
  return { ...env, ...(await readRuntimeSecrets(env, (id) => Promise.resolve(sample(id)))) };
}
