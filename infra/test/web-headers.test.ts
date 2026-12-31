/**
 * R23.8: the web distribution's own security headers. The CSP ships report-only until
 * `webCspEnforce=true`, and its connect-src is the API origin and nothing else.
 */

import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { createStagingApp } from '../lib/staging.js';
import { webContentSecurityPolicy } from '../lib/web-csp.js';
import { synthesize } from './helpers.js';

type Json = Record<string, any>;

/** The stack's one response headers policy (asserted in a test), its custom headers by name. */
function headersOf(web: Template) {
  const policies = Object.values(web.findResources('AWS::CloudFront::ResponseHeadersPolicy'));
  const config: Json = policies[0]!.Properties.ResponseHeadersPolicyConfig;
  const custom = Object.fromEntries(
    (config.CustomHeadersConfig.Items as Json[]).map((h) => [h.Header, h]),
  );
  return { config, security: config.SecurityHeadersConfig as Json, custom };
}

const EXPECTED_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; " +
  "img-src 'self' blob:; connect-src https://api.staging.suasqrf.com; manifest-src 'self'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

describe('web security headers', () => {
  it('builds the CSP from the configured API hostname', () => {
    expect(webContentSecurityPolicy('https://api.staging.suasqrf.com')).toBe(EXPECTED_CSP);
    const { custom } = headersOf(synthesize({ apiHostname: 'api2.suasqrf.com' }).web);
    expect(custom['Content-Security-Policy-Report-Only'].Value).toContain(
      'connect-src https://api2.suasqrf.com;',
    );
  });

  it('attaches its own policy to the distribution, not the AWS managed one', () => {
    const { web } = synthesize();
    const [distribution] = Object.values(web.findResources('AWS::CloudFront::Distribution'));
    const behavior: Json = distribution!.Properties.DistributionConfig.DefaultCacheBehavior;
    const policyIds = Object.keys(web.findResources('AWS::CloudFront::ResponseHeadersPolicy'));
    expect(policyIds).toHaveLength(1);
    const [policyId] = policyIds;
    expect(behavior.ResponseHeadersPolicyId).toEqual({ Ref: policyId });
  });

  describe.each([
    { enforce: 'false', sent: 'Content-Security-Policy-Report-Only' },
    { enforce: 'true', sent: 'Content-Security-Policy' },
  ])('webCspEnforce=$enforce', ({ enforce, sent }) => {
    const { security, custom } = headersOf(synthesize({ webCspEnforce: enforce }).web);

    it(`sends the CSP only as ${sent}`, () => {
      if (enforce === 'true') {
        expect(security.ContentSecurityPolicy).toEqual({
          ContentSecurityPolicy: EXPECTED_CSP,
          Override: true,
        });
        expect(custom['Content-Security-Policy-Report-Only']).toBeUndefined();
      } else {
        expect(security.ContentSecurityPolicy).toBeUndefined();
        expect(custom['Content-Security-Policy-Report-Only']).toEqual({
          Header: 'Content-Security-Policy-Report-Only',
          Value: EXPECTED_CSP,
          Override: true,
        });
      }
    });

    it('sends HSTS with includeSubDomains, DENY framing and the Permissions-Policy', () => {
      expect(security.StrictTransportSecurity).toEqual({
        AccessControlMaxAgeSec: 31_536_000,
        IncludeSubdomains: true,
        Override: true,
      });
      expect(security.FrameOptions).toEqual({ FrameOption: 'DENY', Override: true });
      expect(security.ContentTypeOptions).toEqual({ Override: true });
      expect(security.ReferrerPolicy).toEqual({
        ReferrerPolicy: 'strict-origin-when-cross-origin',
        Override: true,
      });
      expect(custom['Permissions-Policy']).toEqual({
        Header: 'Permissions-Policy',
        Value: 'camera=(self), geolocation=(), microphone=(), payment=(), usb=()',
        Override: true,
      });
    });
  });

  it('refuses a webCspEnforce that is not true or false', () => {
    expect(() => synthesize({ webCspEnforce: 'yes' })).toThrow(
      'Context "webCspEnforce" must be true or false.',
    );
  });

  it('allows the execute-api URLs of its region when there are no custom domains', () => {
    const stacks = createStagingApp(
      new App({
        context: {
          region: 'us-east-2',
          customDomains: 'false',
          webOrigin: 'https://d1.cloudfront.net',
          vaSandbox: 'true',
          safetyCopyMode: 'approved',
        },
      }),
    );
    const { custom } = headersOf(Template.fromStack(stacks.web));
    expect(custom['Content-Security-Policy-Report-Only'].Value).toContain(
      'connect-src https://*.execute-api.us-east-2.amazonaws.com;',
    );
  });
});
