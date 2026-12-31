/**
 * The web SPA: a private S3 bucket behind CloudFront with Origin Access Control, on the
 * web hostname, HTTPS only, with unknown paths answered by index.html (client-side routes).
 * Without a zone and certificate it serves on the distribution's own cloudfront.net domain.
 * Responses carry the web security headers below (R23.8).
 *
 * `web/dist` is uploaded only when it exists at synth time, so a synth works before the web
 * app has been built. Build it with VITE_SUAS_API_BASE_URL set to the API origin first.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';
import { deploymentPipelineEnabled } from './deployment-mode.js';
import { repoRoot } from './lambda-code.js';

export interface WebStackProps extends StackProps {
  /** With `certificate`, serves `webHostname`; without both, the CloudFront domain. */
  readonly zone?: route53.IHostedZone;
  readonly webHostname: string;
  /** Certificate for `webHostname`: from the us-east-1 stack, or the ARN of one made by CLI. */
  readonly certificate?: acm.ICertificate | string;
  /** The API origin the SPA calls (its only connect-src), e.g. https://api.staging.suasqrf.com. */
  readonly apiOrigin: string;
  /** true: Content-Security-Policy; false: the same policy as Content-Security-Policy-Report-Only. */
  readonly enforceCsp: boolean;
}

/**
 * The SPA's CSP. The built app has no inline script or style tag; React sets style props through
 * the CSSOM, which style-src does not govern. Blob images are the licence photo previews; the app
 * uses no data: URLs, so they stay blocked.
 */
export function webContentSecurityPolicy(apiOrigin: string): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' blob:",
    `connect-src ${apiOrigin}`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** The licence selfie step uses the camera on this origin; nothing else is allowed. */
export const WEB_PERMISSIONS_POLICY =
  'camera=(self), geolocation=(), microphone=(), payment=(), usb=()';

export class WebStack extends Stack {
  readonly bucket: s3.Bucket;
  readonly distribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: WebStackProps) {
    super(scope, id, props);
    const pipeline = deploymentPipelineEnabled(this);
    if ((props.zone === undefined) !== (props.certificate === undefined)) {
      throw new Error('WebStack needs both a zone and a certificate, or neither.');
    }
    const certificate =
      typeof props.certificate === 'string'
        ? acm.Certificate.fromCertificateArn(this, 'Certificate', props.certificate)
        : props.certificate;

    this.bucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      // The site is rebuilt from web/dist, so it can go with the stack.
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const csp = webContentSecurityPolicy(props.apiOrigin);
    const headers = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      comment: `SUAS web security headers (CSP ${props.enforceCsp ? 'enforced' : 'report-only'})`,
      securityHeadersBehavior: {
        ...(props.enforceCsp
          ? { contentSecurityPolicy: { contentSecurityPolicy: csp, override: true } }
          : {}),
        strictTransportSecurity: {
          accessControlMaxAge: Duration.days(365),
          includeSubdomains: true,
          override: true,
        },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        contentTypeOptions: { override: true },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
        // Kept from the AWS managed security-headers policy this replaces.
        xssProtection: { protection: true, modeBlock: true, override: true },
      },
      customHeadersBehavior: {
        customHeaders: [
          { header: 'Permissions-Policy', value: WEB_PERMISSIONS_POLICY, override: true },
          ...(props.enforceCsp
            ? []
            : [{ header: 'Content-Security-Policy-Report-Only', value: csp, override: true }]),
        ],
      },
    });

    const spaFallback = (httpStatus: number): cloudfront.ErrorResponse => ({
      httpStatus,
      responseHttpStatus: 200,
      responsePagePath: '/index.html',
      ttl: Duration.seconds(0),
    });

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      defaultRootObject: 'index.html',
      ...(certificate !== undefined ? { domainNames: [props.webHostname], certificate } : {}),
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        responseHeadersPolicy: headers,
        compress: true,
        // Pipeline builds revalidate index.html at the edge; hashed assets keep their own long TTL.
        ...(pipeline
          ? {
              cachePolicy: new cloudfront.CachePolicy(this, 'RevalidatingCache', {
                minTtl: Duration.seconds(0),
                defaultTtl: Duration.seconds(0),
                maxTtl: Duration.days(365),
                enableAcceptEncodingGzip: true,
                enableAcceptEncodingBrotli: true,
              }),
            }
          : {}),
      },
      // With OAC and no list permission, S3 answers 403 for a missing key.
      errorResponses: [spaFallback(403), spaFallback(404)],
    });

    if (props.zone !== undefined) {
      const zone = props.zone;
      const target = route53.RecordTarget.fromAlias(
        new targets.CloudFrontTarget(this.distribution),
      );
      const recordName = props.webHostname;
      new route53.ARecord(this, 'WebAlias', { zone, recordName, target });
      new route53.AaaaRecord(this, 'WebAliasIpv6', { zone, recordName, target });
    }

    const distDir = path.join(repoRoot, 'web', 'dist');
    if (existsSync(path.join(distDir, 'index.html'))) {
      // Pipeline builds upload hashed assets first and never prune them, so a browser holding the
      // previous index.html can still load its chunks during a deploy or rollback.
      const assets = pipeline
        ? new s3deploy.BucketDeployment(this, 'SiteAssets', {
            sources: [s3deploy.Source.asset(distDir)],
            destinationBucket: this.bucket,
            exclude: ['*'],
            include: ['assets/*'],
            prune: false,
            cacheControl: [
              s3deploy.CacheControl.setPublic(),
              s3deploy.CacheControl.maxAge(Duration.days(365)),
              s3deploy.CacheControl.immutable(),
            ],
            logGroup: new logs.LogGroup(this, 'SiteAssetsLogs', {
              retention: logs.RetentionDays.ONE_MONTH,
              removalPolicy: RemovalPolicy.DESTROY,
            }),
          })
        : undefined;
      const siteFiles = new s3deploy.BucketDeployment(this, 'SiteFiles', {
        sources: [s3deploy.Source.asset(distDir)],
        destinationBucket: this.bucket,
        distribution: this.distribution,
        distributionPaths: ['/*'],
        ...(pipeline
          ? {
              exclude: ['assets/*'],
              prune: false,
              cacheControl: [
                s3deploy.CacheControl.noCache(),
                s3deploy.CacheControl.maxAge(Duration.seconds(0)),
                s3deploy.CacheControl.mustRevalidate(),
              ],
            }
          : {}),
        logGroup: new logs.LogGroup(this, 'SiteFilesLogs', {
          retention: logs.RetentionDays.ONE_MONTH,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
      });
      if (assets !== undefined) siteFiles.node.addDependency(assets);
    }

    const webHost =
      props.zone !== undefined ? props.webHostname : this.distribution.distributionDomainName;
    new CfnOutput(this, 'WebUrl', { value: `https://${webHost}` });
  }
}
