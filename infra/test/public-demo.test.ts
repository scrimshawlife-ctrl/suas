/**
 * R16.1, R16.2 (released in SUAS-specs 0.11.0): `-c publicDemo=true` sets SUAS_EARLY_ACCESS
 * (R21.2, SUAS-specs 0.14.0) on the API, worker, migrate and relay functions and throttles the sign-in challenge routes. Off,
 * the template carries none of it. Offline, against the in-memory templates.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { synthesize, type Synthesized } from './helpers.js';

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

let off: Synthesized;
let on: Synthesized;
beforeAll(() => {
  off = synthesize();
  on = synthesize({ publicDemo: 'true' });
});

describe('early access deploy switch', () => {
  it('adds nothing by default: no SUAS_EARLY_ACCESS, no route settings, only $default', () => {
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
  it('takes the challenge-route throttle from publicDemoThrottleRate and publicDemoThrottleBurst', () => {
    const tuned = synthesize({
      publicDemo: 'true',
      publicDemoThrottleRate: '7',
      publicDemoThrottleBurst: '11',
    });
    const settings = stage(tuned.backend)?.RouteSettings as Record<string, unknown>;
    for (const key of ['POST /api/v0/auth/challenges', 'POST /app/auth/challenges']) {
      expect(settings[key]).toEqual({ ThrottlingRateLimit: 7, ThrottlingBurstLimit: 11 });
    }
    expect(() => synthesize({ publicDemo: 'true', publicDemoThrottleRate: '0' })).toThrow(
      /publicDemoThrottleRate/,
    );
  });
});
