/**
 * R16.1, R16.2 (released in SUAS-specs 0.11.0), R21.2 (SUAS-specs 0.14.0): `-c earlyAccess=true`
 * sets SUAS_EARLY_ACCESS on the API, worker, migrate and relay functions and throttles the sign-in
 * challenge routes. Off, the template carries none of it. Offline, against the in-memory templates.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { tryLoadConfig } from '../../src/config/index.js';
import { synthesize, validationEnv, type Synthesized } from './helpers.js';

type Resource = { Type: string; Properties?: Record<string, any> };
type Template = Synthesized['backend'];
const ofType = (t: Template, type: string): Resource[] =>
  Object.values(t.toJSON().Resources as Record<string, Resource>).filter((r) => r.Type === type);
const earlyAccessHandlers = (t: Template): string[] =>
  ofType(t, 'AWS::Lambda::Function')
    .filter((fn) => fn.Properties?.Environment?.Variables?.SUAS_EARLY_ACCESS === 'enabled')
    .map((fn) => String(fn.Properties?.Handler))
    .sort();
const stage = (t: Template) => ofType(t, 'AWS::ApiGatewayV2::Stage')[0]?.Properties;
const routeKeys = (t: Template) =>
  ofType(t, 'AWS::ApiGatewayV2::Route').map((r) => String(r.Properties?.RouteKey));
const IN_VPC_HANDLERS = ['job-worker.handler', 'migrate.handler', 'run.sh'];
const envOf = (t: Template, handler: string): Record<string, unknown> =>
  ofType(t, 'AWS::Lambda::Function').find((fn) => fn.Properties?.Handler === handler)?.Properties
    ?.Environment?.Variables ?? {};

let off: Synthesized;
let on: Synthesized;
beforeAll(() => {
  off = synthesize();
  on = synthesize({ earlyAccess: 'true' });
});

describe('early access deploy switch', () => {
  it('is off by default: no SUAS_EARLY_ACCESS, no route settings, only $default', () => {
    expect(earlyAccessHandlers(off.backend)).toEqual([]);
    for (const fn of ofType(off.backend, 'AWS::Lambda::Function')) {
      expect(Object.keys(fn.Properties?.Environment?.Variables ?? {})).not.toContain(
        'SUAS_EARLY_ACCESS',
      );
    }
    expect(stage(off.backend)).not.toHaveProperty('RouteSettings');
    expect(routeKeys(off.backend)).toEqual(['$default']);
  });

  it('sets SUAS_EARLY_ACCESS=enabled on the api, worker, migrate and relay functions', () => {
    expect(earlyAccessHandlers(on.backend)).toEqual([
      'email-relay.handler',
      'job-worker.handler',
      'migrate.handler',
      'run.sh',
    ]);
    // Owner review on #363: the relay opens its allowlist only with SUAS_ENV=STAGING too.
    const relay = ofType(on.backend, 'AWS::Lambda::Function').find(
      (fn) => fn.Properties?.Handler === 'email-relay.handler',
    );
    expect(relay?.Properties?.Environment?.Variables?.SUAS_ENV).toBe('STAGING');
    // R21.2 (SUAS-specs 0.14.0): the app refuses the old name at startup, so it is never emitted.
    for (const fn of ofType(on.backend, 'AWS::Lambda::Function')) {
      expect(Object.keys(fn.Properties?.Environment?.Variables ?? {})).not.toContain(
        'SUAS_PUBLIC_DEMO',
      );
    }
  });

  // Every route that issues a sign-in challenge (src/http/routes/auth.ts and ui.ts).
  it('throttles every challenge-issuing route at 2 rps, burst 5, and keeps the stage at 50/100', () => {
    const challengeRoutes = ['POST /api/v0/auth/challenges', 'POST /app/auth/challenges'];
    expect(routeKeys(on.backend).sort()).toEqual(['$default', ...challengeRoutes].sort());
    const settings = stage(on.backend)?.RouteSettings as Record<string, unknown>;
    expect(Object.keys(settings).sort()).toEqual([...challengeRoutes].sort());
    for (const key of challengeRoutes) {
      expect(settings[key]).toEqual({ ThrottlingRateLimit: 2, ThrottlingBurstLimit: 5 });
    }
    expect(stage(on.backend)?.DefaultRouteSettings).toEqual({
      ThrottlingBurstLimit: 100,
      ThrottlingRateLimit: 50,
    });
  });

  // Owner review on #363: the route throttle is CDK context, with today's values as defaults.
  it('takes the challenge-route throttle from earlyAccessThrottleRate and earlyAccessThrottleBurst', () => {
    const tuned = synthesize({
      earlyAccess: 'true',
      earlyAccessThrottleRate: '7',
      earlyAccessThrottleBurst: '11',
    });
    const settings = stage(tuned.backend)?.RouteSettings as Record<string, unknown>;
    for (const key of ['POST /api/v0/auth/challenges', 'POST /app/auth/challenges']) {
      expect(settings[key]).toEqual({ ThrottlingRateLimit: 7, ThrottlingBurstLimit: 11 });
    }
    expect(() => synthesize({ earlyAccess: 'true', earlyAccessThrottleRate: '0' })).toThrow(
      /earlyAccessThrottleRate/,
    );
  });

  // R21.2 (SUAS-specs 0.14.0): each old key is refused with a message naming its new key.
  it('refuses the old publicDemo context keys, naming the new key', () => {
    const renamed: ReadonlyArray<readonly [string, string]> = [
      ['publicDemo', 'earlyAccess'],
      ['publicDemoThrottleRate', 'earlyAccessThrottleRate'],
      ['publicDemoThrottleBurst', 'earlyAccessThrottleBurst'],
    ];
    for (const [oldKey, newKey] of renamed) {
      expect(() => synthesize({ [oldKey]: oldKey === 'publicDemo' ? 'true' : '2' })).toThrow(
        new RegExp(`"${oldKey}" is refused: it was renamed "${newKey}"`),
      );
    }
  });
});

describe('early-access runtime values', () => {
  it('runs manual fulfillment, no Support Signal and the approved crisis copy', () => {
    for (const handler of IN_VPC_HANDLERS) {
      // Ruling R5: the fake adapter fabricates PROVIDER_ACCEPTED, so real users get manual.
      expect(envOf(on.backend, handler), handler).toMatchObject({
        SUAS_TRANSPORTATION_ADAPTER_MODE: 'manual',
        SUAS_SHELTER_ADAPTER_MODE: 'manual',
        SUAS_FOOD_ADAPTER_MODE: 'manual',
        SUAS_PEER_SUPPORT_ADAPTER_MODE: 'manual',
        SUAS_SUPPORT_SIGNAL_MODE: 'disabled',
        SUAS_SAFETY_COPY_MODE: 'approved',
      });
      // Synthetic STAGING keeps its fakes and fixtures.
      expect(envOf(off.backend, handler), handler).toMatchObject({
        SUAS_TRANSPORTATION_ADAPTER_MODE: 'fake',
        SUAS_SUPPORT_SIGNAL_MODE: 'fixture',
        SUAS_SAFETY_COPY_MODE: 'placeholder_test_only',
      });
    }
  });

  it('reads no fixture parameter, so it deploys without the registry or mailbox', async () => {
    const json = on.backend.toJSON();
    const ssmNames = Object.values(json.Parameters as Record<string, { Default?: string }>).map(
      (p) => p.Default,
    );
    expect(ssmNames).toContain('/suas/staging/email-from');
    expect(ssmNames).not.toContain('/suas/staging/fixture-registry');
    expect(ssmNames).not.toContain('/suas/staging/fixture-mailbox');
    for (const fn of ofType(on.backend, 'AWS::Lambda::Function')) {
      expect(Object.keys(fn.Properties?.Environment?.Variables ?? {})).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^SUAS_STAGING_FIXTURE_/)]),
      );
    }
    // The application accepts each in-VPC function's environment.
    const resources = { ...json.Resources, ...json.Parameters };
    for (const handler of IN_VPC_HANDLERS) {
      const result = tryLoadConfig(await validationEnv(envOf(on.backend, handler), resources));
      expect(result.ok ? [] : result.issues, handler).toEqual([]);
      if (result.ok) expect(result.config.earlyAccess, handler).toBe(true);
    }
  });

  it('refuses the placeholder crisis copy and the VA sandbox with early access', () => {
    expect(() =>
      synthesize({ earlyAccess: 'true', safetyCopyMode: 'placeholder_test_only' }),
    ).toThrow(/safetyCopyMode=placeholder_test_only" is refused with earlyAccess=true/);
    expect(() => synthesize({ earlyAccess: 'true', vaSandbox: 'true' })).toThrow(
      /vaSandbox=true" is refused with earlyAccess=true/,
    );
  });
});
