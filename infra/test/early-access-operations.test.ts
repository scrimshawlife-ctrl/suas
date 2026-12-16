/**
 * R21.15 (SUAS-specs, the contributor's call): the template facts the early-access operations
 * runbook (docs/runbooks/early-access-operations.md) relies on. The default-layout checks of the
 * endpoint and the runtime secrets live in staging.test.ts ("network", "functions"); the
 * vaProduction switch itself in va-verify.test.ts. Offline, against the in-memory templates.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { tryLoadConfig } from '../../src/config/index.js';
import { synthesize, validationEnv, type Synthesized } from './helpers.js';

type Resource = { Type: string; Properties?: Record<string, any> };
type Template = Synthesized['backend'];
const resourcesOf = (t: Template): Record<string, Resource> =>
  t.toJSON().Resources as Record<string, Resource>;
const parametersOf = (t: Template): Record<string, { Type: string; Default?: string }> =>
  (t.toJSON().Parameters ?? {}) as Record<string, { Type: string; Default?: string }>;
const functions = (t: Template): Array<[string, Resource]> =>
  Object.entries(resourcesOf(t)).filter(([, r]) => r.Type === 'AWS::Lambda::Function');
const envOf = (fn: Resource): Record<string, unknown> =>
  (fn.Properties?.Environment?.Variables ?? {}) as Record<string, unknown>;
const apiEnv = (t: Template): Record<string, unknown> =>
  envOf(functions(t).find(([, fn]) => fn.Properties?.Handler === 'run.sh')?.[1] ?? { Type: '' });
const ALLOWLIST_PARAMETER = '/suas/staging/va-production-allowlist';
const VA_VARIABLE = /^SUAS_VA_(CONFIRMATION|PRODUCTION)_/;

let compromised: Synthesized;
let production: Synthesized;
beforeAll(() => {
  // The runbook's compromise response: the same early-access deploy, minus vaProduction.
  compromised = synthesize({ earlyAccess: 'true' });
  production = synthesize({ earlyAccess: 'true', vaProduction: 'true' });
});

describe('compromise response: redeploy without vaProduction (R21.15 (a))', () => {
  it('drops the production secret, the allowlist read and every VA variable', async () => {
    const t = compromised.backend;
    expect(Object.keys(parametersOf(t))).not.toContain('VaProductionSecretArn');
    expect(Object.values(parametersOf(t)).map((p) => p.Default)).not.toContain(ALLOWLIST_PARAMETER);
    expect(Object.keys(resourcesOf(t)).filter((id) => id.startsWith('VaVerify'))).toEqual([]);
    expect(Object.keys(t.toJSON().Outputs ?? {})).not.toContain('VaVerifySecretArn');
    for (const [id, fn] of functions(t)) {
      expect(
        Object.keys(envOf(fn)).filter((name) => VA_VARIABLE.test(name)),
        id,
      ).toEqual([]);
    }
    // Nothing anywhere in the template still names the production target.
    expect(JSON.stringify(t.toJSON())).not.toMatch(/VaProduction|va-production|api\.va\.gov/);
    // The API then starts with VA confirmation disabled (503 ID_VERIFICATION_UNAVAILABLE).
    const resources = { ...resourcesOf(t), ...parametersOf(t) };
    const result = tryLoadConfig(await validationEnv(apiEnv(t), resources));
    expect(result.ok ? [] : result.issues).toEqual([]);
    if (result.ok) expect(result.config.vaConfirmation.mode).toBe('disabled');
  });

  it('has all three only with vaProduction, so the redeploy is the whole switch', () => {
    const t = production.backend;
    expect(Object.keys(parametersOf(t))).toContain('VaProductionSecretArn');
    expect(Object.values(parametersOf(t)).map((p) => p.Default)).toContain(ALLOWLIST_PARAMETER);
    expect(apiEnv(t)).toMatchObject({ SUAS_VA_CONFIRMATION_MODE: 'production' });
    expect(apiEnv(t)).toHaveProperty('SUAS_VA_PRODUCTION_ALLOWLIST');
    const verify = functions(t).find(([, fn]) => fn.Properties?.Handler === 'va-verify.handler');
    expect(envOf(verify?.[1] ?? { Type: '' })).toMatchObject({
      SUAS_VA_CONFIRMATION_TARGET: 'production',
    });
  });
});

describe('Secrets Manager endpoint on the early-access layout (R21.12 (c), R21.15 (d))', () => {
  const secretsEndpoint = (t: Template): Resource | undefined =>
    Object.values(resourcesOf(t)).find(
      (r) =>
        r.Type === 'AWS::EC2::VPCEndpoint' &&
        JSON.stringify(r.Properties?.ServiceName).includes('secretsmanager'),
    );

  it('stays one interface endpoint in the first isolated subnet, serving the five in-VPC secrets', () => {
    for (const t of [compromised.backend, production.backend]) {
      const endpoint = secretsEndpoint(t)?.Properties;
      expect(endpoint?.VpcEndpointType).toBe('Interface');
      expect(endpoint?.PrivateDnsEnabled).toBe(true);
      expect(endpoint?.SubnetIds).toEqual([
        { Ref: expect.stringMatching(/^VpcisolatedSubnet1Subnet/) },
      ]);
      const [statement] = endpoint?.PolicyDocument?.Statement as Array<Record<string, any>>;
      expect(statement?.Action).toBe('secretsmanager:GetSecretValue');
      // The VA production secret is not among them: the verify function reads it outside the VPC.
      expect([statement?.Resource].flat()).toHaveLength(5);
      expect(JSON.stringify(statement?.Resource)).not.toContain('VaProductionSecretArn');
    }
  });

  it('leaves the verify function outside the VPC, so the endpoint zone does not gate VA', () => {
    const verify = functions(production.backend).find(
      ([, fn]) => fn.Properties?.Handler === 'va-verify.handler',
    );
    expect(verify?.[1].Properties?.VpcConfig).toBeUndefined();
  });

  it('puts no secret value or dynamic reference in any function environment', () => {
    for (const t of [compromised.backend, production.backend]) {
      for (const [id, fn] of functions(t)) {
        expect(JSON.stringify(envOf(fn)), id).not.toContain('{{resolve:');
        for (const name of ['SUAS_SESSION_SECRET', 'SUAS_FINGERPRINT_KEY', 'SUAS_SCRY_API_TOKEN']) {
          expect(envOf(fn), id).not.toHaveProperty(name);
        }
        expect(envOf(fn), id).not.toHaveProperty('SUAS_FINGERPRINT_KEY_PREVIOUS');
      }
    }
  });
});
