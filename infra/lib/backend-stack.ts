/**
 * The STAGING backend (synthetic, or early access with real users under R21.1): network,
 * database, the API, the scheduled job worker, the migrate function, the email relay, and the
 * assets bucket. Inference is off unless `-c modelInference=bedrock` adds the inference relay and
 * its guardrail (R17.1/R17.3, released in 0.11.0). Chat push stays off (R6.12 is not accepted).
 *
 * Design rules (user decisions of 2026-11-05):
 *  - The VPC has isolated subnets only. There is no NAT gateway and no internet gateway
 *    route. Lambdas reach AWS through a gateway endpoint (S3) and interface endpoints for
 *    the services the code calls, and nothing else.
 *  - Every in-VPC Lambda connects to the RDS instance endpoint directly with verified TLS; the
 *    Lambda interface endpoint sits in one zone. Lean synthetic STAGING (R14.1 proposal);
 *    infra/README.md "Before production" restores RDS Proxy and a multi-AZ endpoint.
 *  - Secrets live in Secrets Manager. R21.9 (SUAS-specs 0.14.0): a function's environment holds
 *    only secret ARNs (`*_SECRET_ID`); the code reads the values at startup
 *    (src/aws/runtime-secrets.ts), and each role may read exactly the secrets it is given.
 */

import { createHash } from 'node:crypto';
import {
  ArnFormat,
  CfnOutput,
  CfnParameter,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  type StackProps,
} from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwIntegrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { AccessLogFormat } from 'aws-cdk-lib/aws-apigateway';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as schedulerTargets from 'aws-cdk-lib/aws-scheduler-targets';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { APP_DATABASE_ROLE } from '../../src/db/app-role.js';
import { EXPECTED_SCHEMA_VERSION } from '../../src/db/schema-version.js';
import { VA_CONFIRMATION_PRODUCTION_BASE_URL } from '../../src/identity/va-confirmation.js';
import { RELEASE_MANIFEST, SPEC_VERSION } from '../../src/release/pins.js';
import { addServiceAlarms } from './alarms.js';
import type { EnvironmentConfig } from './config.js';
import { RDS_CA_BUNDLE_FILE, suasLambdaCode } from './lambda-code.js';
import { applyDeploymentMode, deploymentPipelineEnabled } from './deployment-mode.js';
import { EmailRelay } from './email-relay.js';
import { InferenceRelay } from './inference-relay.js';
import { VaVerify } from './va-verify.js';

export interface BackendStackProps extends StackProps {
  readonly config: EnvironmentConfig;
  /** Absent when customDomains is false: the API is served on its execute-api URL. */
  readonly zone?: route53.IHostedZone;
}

const DB_NAME = 'suas';
const DB_PORT = 5432;
const API_PORT = '8080';
const LOG_RETENTION = logs.RetentionDays.ONE_MONTH;
/** The AWS-published Lambda Web Adapter layer lives in an AWS-owned account. */
const WEB_ADAPTER_LAYER_PUBLISHER = '753240598075';
/** Licence review images (suas-specs SCRY_LICENCE_FALLBACK.md §2.3, R10.1, released in 0.10.0). */
const LICENCE_REVIEWS_PREFIX = 'licence-reviews/';
/**
 * Stored beside every keyed hash (VA_CONFIRMATION_FLOW.md §2.1). Change it whenever the key
 * changes; rotation follows docs/runbooks/early-access-operations.md §4 (R21.12: no plain keys).
 */
const FINGERPRINT_KEY_ID = 'staging-1';
// R14.1 (SUAS-specs #100): nominal active-pool budget, requiring live session qualification:
// API 15 x pool 3 + worker 2 x pool 3 + migrate 1 x pool 1 = 52, with max_connections pinned to 80 (reserved slots reduce usable capacity).
const API_RESERVED_CONCURRENCY = 15;
const JOB_WORKER_RESERVED_CONCURRENCY = 2;
const MIGRATE_RESERVED_CONCURRENCY = 1;
// R19.9 (D-073, released in 0.12.0): no database connections, so outside the budget above. One cap
// shared by every user and tenant: accepted for STAGING (SUAS-specs #128, owner answer 8);
// multi-tenant production needs a per-tenant cap first.
const INFERENCE_RELAY_RESERVED_CONCURRENCY = 10;
// Pinned below the memory formula's default (at most 112 on db.t4g.micro), so the budget above is
// checked against the limit the instance really has. A static parameter: changing it needs a reboot.
const DB_MAX_CONNECTIONS = 80;
const DB_CONNECTIONS_ALARM = 70;
// URL-safe, so a password can sit inside DATABASE_URL unescaped. Keeps `-` and `_`: Secrets
// Manager needs one punctuation character it may use, or generation fails.
const DB_PASSWORD_EXCLUDED_CHARACTERS = '"%+~`#$&*()|[]{}:;<>?!\'/@\\=,^. ';

type Env = Record<string, string>;

/** SSM parameter `/suas/<environment>/<name>` (fixture-registry, fixture-mailbox, email-from). */
export function fixtureParameterName(environment: string, name: string): string {
  return `/suas/${environment}/${name}`;
}

export class BackendStack extends Stack {
  private readonly zoneNames: string[];

  /**
   * The zones CloudFormation resolves (or the pinned context list). Overriding the getter keeps
   * an account-bound synth lookup-free: the default asks the account for its zones.
   */
  override get availabilityZones(): string[] {
    return this.zoneNames;
  }

  constructor(scope: Construct, id: string, props: BackendStackProps) {
    super(scope, id, props);
    const { config, zone } = props;
    this.zoneNames =
      config.availabilityZones.length > 0
        ? [...config.availabilityZones]
        : [Fn.select(0, Fn.getAzs(config.region)), Fn.select(1, Fn.getAzs(config.region))];
    const isolated: ec2.SubnetSelection = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };

    // ---------------------------------------------------------------- network
    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.20.0.0/16'),
      availabilityZones: this.zoneNames,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    const lambdaSg = new ec2.SecurityGroup(this, 'LambdaSg', {
      vpc,
      description: 'API and job worker functions',
      allowAllOutbound: false,
    });
    const migrateSg = new ec2.SecurityGroup(this, 'MigrateSg', {
      vpc,
      description: 'Migrate function (connects to the instance directly)',
      allowAllOutbound: false,
    });
    const dbSg = new ec2.SecurityGroup(this, 'DatabaseSg', {
      vpc,
      description: 'RDS instance',
      allowAllOutbound: false,
    });
    const endpointSg = new ec2.SecurityGroup(this, 'EndpointSg', {
      vpc,
      description: 'Interface VPC endpoints',
      allowAllOutbound: false,
    });

    // Lambda -> RDS and migrate -> RDS on 5432. Nothing else. Migrate keeps its own group
    // because it needs no HTTPS egress.
    for (const [sg, label] of [
      [lambdaSg, 'Lambda'],
      [migrateSg, 'Migrate'],
    ] as const) {
      dbSg.connections.allowFrom(sg, ec2.Port.tcp(DB_PORT), `${label} to RDS`);
      sg.connections.allowTo(dbSg, ec2.Port.tcp(DB_PORT), `${label} to RDS`);
    }
    // HTTPS to the interface endpoints and, through the gateway endpoint, S3. These are the
    // only routes out of the subnets, so a wide destination here reaches nothing else.
    endpointSg.connections.allowFrom(lambdaSg, ec2.Port.tcp(443), 'Lambda to VPC endpoints');
    lambdaSg.connections.allowTo(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'AWS APIs via VPC endpoints',
    );
    // R21.9: migrate reads its secrets too. Only to the endpoint group; IAM limits it to them.
    endpointSg.connections.allowFrom(migrateSg, ec2.Port.tcp(443), 'Migrate to VPC endpoints');
    migrateSg.connections.allowTo(endpointSg, ec2.Port.tcp(443), 'Migrate to VPC endpoints');

    const s3Endpoint = vpc.addGatewayEndpoint('S3Endpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
    });
    // One interface endpoint per AWS service the code calls (see README for the source files).
    // Lambda only, to invoke the email relay (suas #305) and, with vaSandbox, the VA verify
    // function (VA_CONFIRMATION_FLOW W9 item 4) and, with modelInference=bedrock, the inference
    // relay (R17.3, released in 0.11.0). No bedrock-runtime endpoint: Bedrock is reached only by the relay.
    // Secrets Manager: the in-VPC functions read their secrets at startup (R21.9).
    // R14.1 proposal: one zone only (the first isolated subnet). Private DNS resolves to that
    // ENI from both zones over the VPC's local route; losing that zone stops relay invokes.
    const endpointSubnets: ec2.SubnetSelection = { subnets: vpc.isolatedSubnets.slice(0, 1) };
    const interfaceEndpoint = (
      endpointId: string,
      service: ec2.InterfaceVpcEndpointAwsService,
    ): ec2.InterfaceVpcEndpoint =>
      vpc.addInterfaceEndpoint(endpointId, {
        service,
        subnets: endpointSubnets,
        securityGroups: [endpointSg],
        // Only the Lambda and migrate security groups may reach the endpoints, not the VPC CIDR.
        open: false,
        privateDnsEnabled: true,
      });
    const lambdaEndpoint = interfaceEndpoint(
      'LambdaEndpoint',
      ec2.InterfaceVpcEndpointAwsService.LAMBDA,
    );
    const secretsEndpoint = interfaceEndpoint(
      'SecretsManagerEndpoint',
      ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
    );

    // --------------------------------------------------------------- database
    const dbParameters = new rds.ParameterGroup(this, 'DatabaseParameters', {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_17 }),
      parameters: { 'rds.force_ssl': '1', max_connections: String(DB_MAX_CONNECTIONS) },
    });
    const database = new rds.DatabaseInstance(this, 'Database', {
      instanceIdentifier: `suas-${config.name}`,
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_17 }),
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.BURSTABLE4_GRAVITON,
        ec2.InstanceSize.MICRO,
      ),
      parameterGroup: dbParameters,
      caCertificate: rds.CaCertificate.RDS_CA_RSA2048_G1,
      vpc,
      vpcSubnets: isolated,
      securityGroups: [dbSg],
      publiclyAccessible: false,
      multiAz: false,
      allocatedStorage: 20,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      backupRetention: Duration.days(7),
      deletionProtection: true,
      removalPolicy: RemovalPolicy.SNAPSHOT,
      databaseName: DB_NAME,
      credentials: rds.Credentials.fromGeneratedSecret('suas_admin', {
        excludeCharacters: DB_PASSWORD_EXCLUDED_CHARACTERS,
      }),
    });
    const dbSecret = database.secret;
    if (dbSecret === undefined) throw new Error('The database must have a generated secret.');

    // R21.9(b): the least-privilege login of the API and job worker. The migrate function creates
    // the role with this password (src/db/app-role.ts) and keeps the admin login itself.
    const appDbSecret = new rds.DatabaseSecret(this, 'AppDatabaseSecret', {
      username: APP_DATABASE_ROLE,
      excludeCharacters: DB_PASSWORD_EXCLUDED_CHARACTERS,
    });
    // Every in-VPC function connects to the instance itself (no RDS Proxy, R14.1 proposal), so
    // each verifies the instance certificate against the shipped RDS CA bundle. DATABASE_URL has
    // no login: the code sets the one from SUAS_DATABASE_SECRET_ID at startup.
    const directDatabase = (login: secretsmanager.ISecret): Env => ({
      DATABASE_URL: `postgresql://${database.dbInstanceEndpointAddress}:${String(DB_PORT)}/${DB_NAME}`,
      SUAS_DATABASE_SECRET_ID: login.secretArn,
      DATABASE_SSL_CA_FILE: `/var/task/${RDS_CA_BUNDLE_FILE}`,
    });

    // ---------------------------------------------------------------- storage
    const assetsBucket = new s3.Bucket(this, 'AssetsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.RETAIN,
      // Licence images must leave no copies (§2.3): no versioning, no replication, and no
      // AWS Backup plan covers this bucket. Tests fail if any of these appear.
      versioned: false,
      lifecycleRules: [
        {
          // Backstop only: the app deletes the images at the decision, and settles an open
          // review as PHOTOS_EXPIRED before this age.
          id: 'LicenceReviewsBackstop',
          prefix: LICENCE_REVIEWS_PREFIX,
          expiration: Duration.days(30),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });

    const sessionSecret = new secretsmanager.Secret(this, 'SessionSecret', {
      description: 'SUAS_SESSION_SECRET: keys challenge and session credential hashing',
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
    });
    // Keys the VA and licence hashes. 64 letters and digits are valid base64 of 48 bytes,
    // which the config validator requires (at least 32).
    const fingerprintKeySecret = new secretsmanager.Secret(this, 'FingerprintKeySecret', {
      description: 'SUAS_FINGERPRINT_KEY: keys the VA identity and licence fingerprints',
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
    });
    const fingerprintEnv: Env = {
      SUAS_FINGERPRINT_KEY_SECRET_ID: fingerprintKeySecret.secretArn,
      SUAS_FINGERPRINT_KEY_ID: FINGERPRINT_KEY_ID,
    };
    // Bearer token for the reader's read endpoint; the same value is set on the reader.
    const scryApiTokenSecret = new secretsmanager.Secret(this, 'ScryApiTokenSecret', {
      description: 'SUAS_SCRY_API_TOKEN: bearer token for the licence reader (job worker only)',
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
    });

    // -------------------------------------------------------------------- api
    const code = suasLambdaCode();

    // R11.5 (D-052): the tenant-id:user-id pairs STAGING admits, R11.7: the mailbox whose
    // plus addresses may be fixture addresses, and suas #305: the Resend sender. The operator
    // creates these String parameters before the first deploy (infra/README.md). CloudFormation resolves them at each deploy,
    // so no function reads SSM at run time and none gets an SSM grant.
    const fixtureParameter = (name: string): string =>
      ssm.StringParameter.valueForStringParameter(this, fixtureParameterName(config.name, name));
    // R21.6: an operator-held String parameter that is not a fixture, such as the VA allowlist.
    const operatorParameter = (name: string): string =>
      ssm.StringParameter.valueForStringParameter(this, `/suas/${config.name}/${name}`);
    // R21.5 (SUAS-specs 0.14.0): early access retires the fixtures, so it reads neither fixture
    // parameter and deploys without them; synthetic STAGING keeps both.
    const fixtureEnv: Env = config.earlyAccess
      ? {}
      : {
          SUAS_STAGING_FIXTURE_REGISTRY: fixtureParameter('fixture-registry'),
          SUAS_STAGING_FIXTURE_MAILBOX: fixtureParameter('fixture-mailbox'),
        };
    // Ruling R5 (R21.9): the fake adapter reports PROVIDER_ACCEPTED for work nobody does
    // (src/fulfillment/adapters.ts), so real users get manual coordination instead.
    const fulfillmentAdapterMode = config.earlyAccess ? 'manual' : 'fake';

    // Settings every function needs for configuration to validate (src/config/schema.ts).
    const baseEnv: Env = {
      SUAS_ENV: config.suasEnv,
      SUAS_SPEC_VERSION: SPEC_VERSION,
      SUAS_RELEASE_MANIFEST: RELEASE_MANIFEST,
      SUAS_ALLOW_REAL_EXTERNAL_EFFECTS: 'false',
      SUAS_SESSION_SECRET_ID: sessionSecret.secretArn,
      SUAS_AWS_REGION: config.region,
      SUAS_BROWSER_AUTH_MODE: 'disabled',
      SUAS_EMAIL_MODE: 'disabled',
      SUAS_SMS_MODE: 'sink',
      SUAS_TRANSPORTATION_ADAPTER_MODE: fulfillmentAdapterMode,
      SUAS_SHELTER_ADAPTER_MODE: fulfillmentAdapterMode,
      SUAS_FOOD_ADAPTER_MODE: fulfillmentAdapterMode,
      SUAS_PEER_SUPPORT_ADAPTER_MODE: 'manual',
      // R21.9(c) (SUAS-specs 0.14.0): early access shows "not available yet" in place of fixtures.
      SUAS_SUPPORT_SIGNAL_MODE: config.earlyAccess ? 'disabled' : 'fixture',
      SUAS_SAFETY_COPY_MODE: config.safetyCopyMode,
      SUAS_SENSITIVE_AGGREGATE_REPORTING: 'disabled',
      // R10.1 is a proposal and the reader's egress (R9.2, owner question 8) is not decided.
      SUAS_LICENCE_READER_MODE: 'disabled',
      SUAS_LOG_LEVEL: 'info',
      SUAS_BUILD_COMMIT: config.buildCommit,
      SUAS_BUILD_TIMESTAMP: config.buildTimestamp,
      DATABASE_POOL_MAX: '3',
      DATABASE_SSL_MODE: 'verify',
      SUAS_MIGRATIONS_MODE: 'off',
      ...fixtureEnv,
    };

    const functionLogGroups = new Map<string, logs.LogGroup>();
    const newFunction = (
      fnId: string,
      options: {
        readonly handler: string;
        readonly env: Env;
        readonly sg: ec2.ISecurityGroup;
        readonly memory: number;
        readonly timeout: Duration;
        readonly layers?: lambda.ILayerVersion[];
        readonly reservedConcurrency?: number;
      },
    ): lambda.Function => {
      const logGroup = new logs.LogGroup(this, `${fnId}Logs`, {
        retention: LOG_RETENTION,
        removalPolicy: RemovalPolicy.DESTROY,
      });
      // No managed policies: the role can write to its own log group and manage the ENIs
      // Lambda needs inside the VPC, and nothing else until a grant below adds it.
      const role = new iam.Role(this, `${fnId}Role`, {
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      });
      logGroup.grantWrite(role);
      functionLogGroups.set(fnId, logGroup);
      role.addToPolicy(
        new iam.PolicyStatement({
          actions: [
            'ec2:CreateNetworkInterface',
            'ec2:DescribeNetworkInterfaces',
            'ec2:DescribeSubnets',
            'ec2:DeleteNetworkInterface',
            'ec2:AssignPrivateIpAddresses',
            'ec2:UnassignPrivateIpAddresses',
          ],
          // These actions cannot be scoped to a resource.
          resources: ['*'],
        }),
      );
      return new lambda.Function(this, fnId, {
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        code,
        handler: options.handler,
        memorySize: options.memory,
        timeout: options.timeout,
        role,
        logGroup,
        vpc,
        vpcSubnets: isolated,
        securityGroups: [options.sg],
        environment: options.env,
        ...(options.layers !== undefined ? { layers: options.layers } : {}),
        ...(options.reservedConcurrency !== undefined
          ? { reservedConcurrentExecutions: options.reservedConcurrency }
          : {}),
      });
    };

    // suas #305: Resend from outside the VPC. The API and worker hand it rendered messages.
    const emailRelay = new EmailRelay(this, 'EmailRelay', {
      code,
      logRetention: LOG_RETENTION,
      fromAddress: fixtureParameter('email-from'),
      fixtureMailbox: fixtureEnv.SUAS_STAGING_FIXTURE_MAILBOX,
    });
    const viaEmailRelay: Env = {
      SUAS_EMAIL_MODE: 'resend',
      SUAS_EMAIL_RELAY_FUNCTION: emailRelay.function.functionName,
    };

    // Without custom domains the CloudFront URL is known only after the first Web deploy.
    const corsOrigin = zone !== undefined ? `https://${config.webHostname}` : config.webOrigin;

    const webAdapterLayer = lambda.LayerVersion.fromLayerVersionArn(
      this,
      'WebAdapterLayer',
      `arn:aws:lambda:${config.region}:${WEB_ADAPTER_LAYER_PUBLISHER}:layer:LambdaAdapterLayerArm64:${String(config.webAdapterLayerVersion)}`,
    );

    const apiFunction = newFunction('ApiFunction', {
      handler: 'run.sh',
      sg: lambdaSg,
      memory: 512,
      timeout: Duration.seconds(30),
      layers: [webAdapterLayer],
      reservedConcurrency: API_RESERVED_CONCURRENCY,
      env: {
        ...baseEnv,
        ...directDatabase(appDbSecret),
        SUAS_MIGRATIONS_MODE: 'validate',
        SUAS_HTTP_HOST: '0.0.0.0',
        SUAS_HTTP_PORT: API_PORT,
        SUAS_BROWSER_AUTH_MODE: 'email_otp',
        SUAS_BROWSER_TENANT_ID: config.browserTenantId,
        // R11.3 (D-038): the v1 web client's origin, which calls this API with Bearer. A
        // non-empty allowlist makes the /app session cookie SameSite=None (src/http/routes/ui.ts).
        ...(corsOrigin !== undefined ? { SUAS_CORS_ALLOWED_ORIGINS: corsOrigin } : {}),
        ...viaEmailRelay,
        // `disabled` unless modelInference=bedrock (R17.1, released in 0.11.0);
        // then the turns go to the inference relay, set below.
        SUAS_MODEL_INFERENCE_MODE: config.modelInference.mode,
        SUAS_OBJECT_STORAGE_MODE: 's3',
        SUAS_S3_BUCKET: assetsBucket.bucketName,
        // No ID-scan provider is chosen (plan §8 item 2) and fake is refused on STAGING (D-052).
        // The request gate does not read this: VA confirmation or self-attestation opens it
        // (VETERAN_VERIFICATION.md §21, released in 0.10.0).
        SUAS_ID_VERIFICATION_MODE: 'disabled',
        // R6.12 is not accepted. Chat still works over REST. The push adapter is not selected.
        SUAS_CHAT_PUSH_MODE: 'disabled',
        ...fingerprintEnv,
        AWS_LAMBDA_EXEC_WRAPPER: '/opt/bootstrap',
        AWS_LWA_PORT: API_PORT,
        AWS_LWA_READINESS_CHECK_PATH: '/api/v0/health',
        AWS_LWA_ASYNC_INIT: 'true',
      },
    });

    const jobWorkerFunction = newFunction('JobWorkerFunction', {
      handler: 'job-worker.handler',
      sg: lambdaSg,
      memory: 512,
      timeout: Duration.minutes(2),
      reservedConcurrency: JOB_WORKER_RESERVED_CONCURRENCY,
      env: {
        ...baseEnv,
        ...directDatabase(appDbSecret),
        ...viaEmailRelay,
        // The licence read job reads the images and deletes them when it settles a review.
        SUAS_OBJECT_STORAGE_MODE: 's3',
        SUAS_S3_BUCKET: assetsBucket.bucketName,
        ...fingerprintEnv,
        SUAS_SCRY_API_TOKEN_SECRET_ID: scryApiTokenSecret.secretArn,
        // SUAS_SCRY_BASE_URL stays unset: no route to the reader's host is built until the
        // owner decides its egress (R9.2). The worker reaches only the VPC endpoints.
      },
    });

    const migrateFunction = newFunction('MigrateFunction', {
      handler: 'migrate.handler',
      sg: migrateSg,
      memory: 512,
      timeout: Duration.minutes(5),
      reservedConcurrency: MIGRATE_RESERVED_CONCURRENCY,
      env: {
        ...baseEnv,
        ...directDatabase(dbSecret),
        SUAS_MIGRATIONS_MODE: 'apply',
        DATABASE_POOL_MAX: '1',
        SUAS_APP_DATABASE_SECRET_ID: appDbSecret.secretArn,
      },
    });

    // ------------------------------------------------------- IAM (least privilege)
    // R21.9(a): each function may read the value of exactly the secrets its environment names.
    // This list is the one source for the role grants and the endpoint policy below.
    const secretsReadBy = new Map<lambda.Function, secretsmanager.ISecret[]>([
      [apiFunction, [appDbSecret, sessionSecret, fingerprintKeySecret]],
      [jobWorkerFunction, [appDbSecret, sessionSecret, fingerprintKeySecret, scryApiTokenSecret]],
      [migrateFunction, [dbSecret, appDbSecret, sessionSecret]],
    ]);
    for (const [fn, secrets] of secretsReadBy) {
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          resources: secrets.map((secret) => secret.secretArn),
        }),
      );
    }
    // Security review of R21.9: the endpoint serves only these roles reading these secrets in this
    // account, so code in the VPC cannot use it to reach other secrets or another account.
    secretsEndpoint.addToPolicy(
      ownAccountEndpointStatement(
        this.account,
        ['secretsmanager:GetSecretValue'],
        [...new Set([...secretsReadBy.values()].flat())].map((secret) => secret.secretArn),
        [...secretsReadBy.keys()],
      ),
    );
    // Email: invoke the email relay and nothing else. Only the inference relay's role has Bedrock.
    emailRelay.function.grantInvoke(apiFunction);
    emailRelay.function.grantInvoke(jobWorkerFunction);

    // VA_CONFIRMATION_FLOW W9 item 4 (R9.2 option (b)): VA calls go through the outside-VPC
    // verify function, built only with `-c vaSandbox=true` or, on early access, `-c
    // vaProduction=true` (R21.6). Off, the API keeps SUAS_VA_CONFIRMATION_MODE=disabled. Only the
    // API may invoke it, over the Lambda endpoint.
    let vaVerify: VaVerify | undefined;
    if (config.vaSandbox || config.vaProduction) {
      const environment = config.vaProduction ? 'PRODUCTION' : 'SANDBOX';
      vaVerify = new VaVerify(this, 'VaVerify', {
        code,
        logRetention: LOG_RETENTION,
        suasEnv: config.suasEnv,
        environment,
      });
      apiFunction.addEnvironment('SUAS_VA_CONFIRMATION_MODE', environment.toLowerCase());
      // The API names the exact production URL it expects (R21.6); the key stays on the function.
      if (environment === 'PRODUCTION') {
        apiFunction.addEnvironment(
          'SUAS_VA_CONFIRMATION_BASE_URL',
          VA_CONFIRMATION_PRODUCTION_BASE_URL,
        );
        // The accounts production serves until a possession factor exists; the operator keeps
        // the tenant-id:user-id pairs in SSM like the fixture registry (infra/README.md).
        apiFunction.addEnvironment(
          'SUAS_VA_PRODUCTION_ALLOWLIST',
          operatorParameter('va-production-allowlist'),
        );
      }
      apiFunction.addEnvironment(
        'SUAS_VA_CONFIRMATION_RELAY_FUNCTION',
        vaVerify.function.functionName,
      );
      vaVerify.function.grantInvoke(apiFunction);
      new CfnOutput(this, 'VaVerifySecretArn', {
        description: `Externally owned VA ${environment.toLowerCase()} secret; no key value is exposed.`,
        value: vaVerify.secretArn,
      });
    }

    // R17.3/R17.5 (released in 0.11.0): built only with modelInference=bedrock.
    // The API hands each model turn to the outside-VPC relay over the Lambda endpoint; only the
    // relay's role may call Bedrock, and only the API may invoke the relay.
    let inferenceRelay: InferenceRelay | undefined;
    if (config.modelInference.mode === 'bedrock') {
      const guardrail = inferenceGuardrail(this, config.name);
      inferenceRelay = new InferenceRelay(this, 'InferenceRelay', {
        code,
        logRetention: LOG_RETENTION,
        suasEnv: config.suasEnv,
        region: config.region,
        modelId: config.modelInference.modelId,
        reservedConcurrency: INFERENCE_RELAY_RESERVED_CONCURRENCY,
        ...guardrail,
      });
      apiFunction.addEnvironment('SUAS_BEDROCK_MODEL_ID', config.modelInference.modelId);
      apiFunction.addEnvironment('SUAS_BEDROCK_GUARDRAIL_ID', guardrail.guardrailId);
      apiFunction.addEnvironment('SUAS_BEDROCK_GUARDRAIL_VERSION', guardrail.guardrailVersion);
      apiFunction.addEnvironment(
        'SUAS_MODEL_INFERENCE_RELAY_FUNCTION',
        inferenceRelay.function.functionName,
      );
      inferenceRelay.function.grantInvoke(apiFunction);
      // R18.7 (released in SUAS-specs 0.11.0): the API alone reads this; it reuses the relay
      // with purpose chat_assist, so no IAM changes. Unset, the API defaults to disabled.
      if (config.chatAssist) apiFunction.addEnvironment('SUAS_CHAT_ASSIST_MODE', 'enabled');
      // R22.3 (SUAS-specs 0.15.0): the same relay and purpose as intake, so no IAM changes.
      if (config.intakeNeededBy) {
        apiFunction.addEnvironment('SUAS_INTAKE_NEEDED_BY_EXTRACTION', 'enabled');
      }
    }
    // R22.17 (SUAS-specs 0.21.0): rules in the API's own code, no model, so no relay or IAM.
    if (config.intakeNeededByReader) {
      apiFunction.addEnvironment('SUAS_INTAKE_NEEDED_BY_READER', 'enabled');
    }
    apiFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        resources: [assetsBucket.arnForObjects('*')],
      }),
    );
    // Without list permission, S3 answers AccessDenied instead of NoSuchKey for a missing key,
    // and the storage adapter maps only NoSuchKey to "not found".
    apiFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [assetsBucket.bucketArn],
      }),
    );
    // The job worker touches licence images only: read and delete under the one prefix.
    jobWorkerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:DeleteObject'],
        resources: [assetsBucket.arnForObjects(`${LICENCE_REVIEWS_PREFIX}*`)],
      }),
    );
    // A missing image must read as 404 (PHOTOS_GONE), not 403 (SCRY_LICENCE_FALLBACK.md L4.7).
    // AWS documents that only for an unconditioned ListBucket, so the grant has no s3:prefix
    // condition. Listing shows key names only, which are opaque ids with no personal data.
    jobWorkerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [assetsBucket.bucketArn],
      }),
    );
    // Round 23 S5: the API and job worker are the only callers of S3 and Lambda in the VPC. Without
    // these policies the endpoints would carry their calls to any bucket or function, another
    // account's included. ListBucket keeps a missing key a 404 (see the role grants above).
    const endpointCallers = [apiFunction, jobWorkerFunction];
    s3Endpoint.addToPolicy(
      ownAccountEndpointStatement(
        this.account,
        ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:ListBucket'],
        [assetsBucket.bucketArn, assetsBucket.arnForObjects('*')],
        endpointCallers,
      ),
    );
    const relays = [emailRelay, vaVerify, inferenceRelay].flatMap((relay) =>
      relay === undefined ? [] : [relay.function.functionArn],
    );
    lambdaEndpoint.addToPolicy(
      ownAccountEndpointStatement(this.account, ['lambda:InvokeFunction'], relays, endpointCallers),
    );
    // ---------------------------------------------------- certificate and domains
    // Without a zone there is no certificate or custom domain: clients use the execute-api URL.
    const apiDomain =
      zone !== undefined ? apiCustomDomain(this, config.apiHostname, zone) : undefined;

    // HTTP API: every route goes to the API function. No request or response bodies, paths,
    // query strings or client addresses are logged; the access log is a fixed metadata record.
    const apiIntegration = new apigwIntegrations.HttpLambdaIntegration(
      'ApiIntegration',
      apiFunction,
      {
        // HTTP API integrations cannot wait longer than 29 seconds.
        timeout: Duration.seconds(29),
      },
    );
    const httpApi = new apigw.HttpApi(this, 'HttpApi', {
      apiName: `suas-${config.name}-api`,
      createDefaultStage: false,
      disableExecuteApiEndpoint: apiDomain !== undefined,
      defaultIntegration: apiIntegration,
    });
    const accessLogs = new logs.LogGroup(this, 'HttpApiAccessLogs', {
      retention: LOG_RETENTION,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const stage = new apigw.HttpStage(this, 'HttpApiStage', {
      httpApi,
      autoDeploy: true,
      throttle: { rateLimit: 50, burstLimit: 100 },
      ...(apiDomain !== undefined ? { domainMapping: { domainName: apiDomain } } : {}),
      accessLogSettings: {
        destination: new apigw.LogGroupLogDestination(accessLogs),
        format: AccessLogFormat.custom(
          JSON.stringify({
            requestId: '$context.requestId',
            routeKey: '$context.routeKey',
            status: '$context.status',
            responseLatency: '$context.responseLatency',
            integrationStatus: '$context.integration.status',
          }),
        ),
      },
    });
    if (config.earlyAccess)
      earlyAccess(
        httpApi,
        stage,
        apiIntegration,
        [apiFunction, jobWorkerFunction, migrateFunction, emailRelay.function],
        emailRelay.function,
        config.earlyAccessThrottle,
      );
    if (zone !== undefined && apiDomain !== undefined) {
      apiAlias(this, config.apiHostname, zone, apiDomain);
    }

    // ------------------------------------------------------------------- jobs
    // One pass of the job worker each minute (outbox drain plus request widening).
    const jobWorkerSchedule = new scheduler.Schedule(this, 'JobWorkerSchedule', {
      description: 'Runs one pass of the job worker: outbox drain and request widening',
      schedule: scheduler.ScheduleExpression.rate(Duration.minutes(1)),
      target: new schedulerTargets.LambdaInvoke(jobWorkerFunction, {
        input: scheduler.ScheduleTargetInput.fromObject({}),
        retryAttempts: 0,
      }),
    });
    if (deploymentPipelineEnabled(this)) {
      applyDeploymentMode(this, {
        api: apiFunction,
        worker: jobWorkerFunction,
        schedule: jobWorkerSchedule,
        databaseIdentifier: database.instanceIdentifier,
        expectedSchemaVersion: EXPECTED_SCHEMA_VERSION,
      });
    }

    // ------------------------------------------------------------------ alarms
    const alarmEmail = new CfnParameter(this, 'AlarmEmail', {
      type: 'String',
      noEcho: true,
      allowedPattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$',
      description: 'Private operator email; confirm the SNS subscription before operation.',
    });
    const alarmTopic = new sns.Topic(this, 'AlarmTopic', { topicName: 'Suas-Staging-Alarms' });
    alarmTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [alarmTopic.topicArn],
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: {
            'aws:SourceArn': this.formatArn({
              service: 'cloudwatch',
              resource: 'alarm',
              resourceName: 'Suas-*',
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
            }),
          },
        },
      }),
    );
    alarmTopic.addSubscription(new subscriptions.EmailSubscription(alarmEmail.valueAsString));
    const alarmAction = new cloudwatchActions.SnsAction(alarmTopic);
    const notify = (alarm: cloudwatch.Alarm): void => {
      alarm.addAlarmAction(alarmAction);
      alarm.addOkAction(alarmAction);
    };
    new CfnOutput(this, 'AlarmTopicArn', { value: alarmTopic.topicArn });
    // Count existing content-free failure messages and notify on ALARM and recovery.
    //   job_failed, sweep_failed: src/jobs/worker.ts (job worker)
    //   chat push failed:         src/chat/send.ts (API, through pino)
    //   relay_ambiguous_ack, relay_unavailable: the email_send outcome (src/notifications/
    //   channels.ts, both) when a relay invoke's answer is lost or the invoke is refused, as when
    //   the one Lambda endpoint zone is down (R14.1). Terms, because the Node runtime prefixes
    //   the job worker's lines, so a JSON selector would not match them.
    const failureTerms = ['job_failed', 'sweep_failed', 'chat push failed'];
    const relayFailure = logs.FilterPattern.anyTerm('relay_ambiguous_ack', 'relay_unavailable');
    const alarmOnLogMatches = (
      logGroup: logs.LogGroup,
      id: string,
      metricName: string,
      filterPattern: logs.IFilterPattern | readonly logs.IFilterPattern[],
      description: string,
    ): void => {
      // Several patterns may feed one metric (an OR a term filter cannot say); a single pattern
      // keeps its `${id}Filter` logical id, so existing filters are not replaced.
      const patterns = Array.isArray(filterPattern) ? filterPattern : [filterPattern];
      patterns.forEach((pattern, index) => {
        logGroup.addMetricFilter(patterns.length === 1 ? `${id}Filter` : `${id}Filter${index}`, {
          filterPattern: pattern,
          metricNamespace: `Suas/${config.name}`,
          metricName,
          metricValue: '1',
          defaultValue: 0,
        });
      });
      notify(
        new cloudwatch.Alarm(this, `${id}Alarm`, {
          alarmDescription: description,
          metric: new cloudwatch.Metric({
            namespace: `Suas/${config.name}`,
            metricName,
            statistic: 'Sum',
            period: Duration.minutes(5),
          }),
          threshold: 1,
          evaluationPeriods: 1,
          comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
      );
    };
    for (const [fnId, label] of [
      ['ApiFunction', 'Api'],
      ['JobWorkerFunction', 'JobWorker'],
    ] as const) {
      const logGroup = functionLogGroups.get(fnId);
      if (logGroup === undefined) throw new Error(`No log group recorded for ${fnId}.`);
      alarmOnLogMatches(
        logGroup,
        `${label}Failure`,
        `${label}FailureMessages`,
        logs.FilterPattern.anyTerm(...failureTerms),
        `${label}: the code logged ${failureTerms.join(', ')}.`,
      );
      alarmOnLogMatches(
        logGroup,
        `${label}RelayFailure`,
        `${label}RelayFailures`,
        relayFailure,
        `${label}: an email relay invoke was refused (relay_unavailable) or its answer lost (relay_ambiguous_ack).`,
      );
    }

    // Missing, unreadable or malformed external keys fail closed and notify the operator.
    if (vaVerify !== undefined) {
      alarmOnLogMatches(
        vaVerify.logGroup,
        'VaVerifyNotConfigured',
        'VaVerifyNotConfigured',
        logs.FilterPattern.allTerms('va_verify_refused', 'not_configured'),
        'VaVerify: a call was refused because the secret holds no valid VA key for its target, could not be read, or the projection is not approved for that target (va_verify_refused, not_configured).',
      );
    }

    // Review 2026-11-24/25 (#367): relay failures and refused turns from the relay's own lines.
    // A malformed event (reason request) and an invalid model answer are refused by design, so
    // they do not count; not_configured catches a broken deploy.
    if (inferenceRelay !== undefined) {
      alarmOnLogMatches(
        inferenceRelay.logGroup,
        'InferenceRelayFailure',
        'InferenceRelayFailures',
        logs.FilterPattern.anyTerm('not_configured', 'unavailable', 'timeout'),
        'InferenceRelay: the relay has malformed settings (not_configured) or a model call was unavailable or timed out.',
      );
      alarmOnLogMatches(
        inferenceRelay.logGroup,
        'InferenceRelayRefusal',
        'InferenceRelayRefusals',
        logs.FilterPattern.allTerms('model_inference', 'refused'),
        'InferenceRelay: the guardrail or a content filter refused a model turn.',
      );
      // A throttle, missing grant, relay crash or API abort is logged only by the API's relay
      // port (src/inference/lambda-relay-inference.ts). Only unavailable and timeout count: a
      // guardrail refusal or an invalid answer is the relay working, and its alarms cover it.
      const apiLogGroup = functionLogGroups.get('ApiFunction');
      if (apiLogGroup === undefined) throw new Error('No log group recorded for ApiFunction.');
      alarmOnLogMatches(
        apiLogGroup,
        'InferenceRelayInvokeFailure',
        'InferenceRelayInvokeFailures',
        [
          logs.FilterPattern.allTerms('model_inference', 'bedrock-relay', 'unavailable'),
          logs.FilterPattern.allTerms('model_inference', 'bedrock-relay', 'timeout'),
        ],
        'Api: a model turn through the inference relay was unavailable or timed out (a throttle, missing grant, relay crash or timeout, or API abort).',
      );
    }

    // 52 is a nominal active-pool budget, not a hard ceiling on frozen/old sessions or other clients.
    notify(
      new cloudwatch.Alarm(this, 'DatabaseConnectionsAlarm', {
        alarmDescription: `Database connections reached ${String(DB_CONNECTIONS_ALARM)} of max_connections ${String(DB_MAX_CONNECTIONS)}; the nominal active-pool budget is 52.`,
        metric: database.metricDatabaseConnections({
          statistic: 'Maximum',
          period: Duration.minutes(5),
        }),
        threshold: DB_CONNECTIONS_ALARM,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    );
    addServiceAlarms(this, {
      stage,
      functions: { Api: apiFunction, JobWorker: jobWorkerFunction },
      database,
      notify,
    });

    // The stage is $default, so the execute-api endpoint is already the bare API origin.
    new CfnOutput(this, 'ApiUrl', {
      value: apiDomain !== undefined ? `https://${config.apiHostname}` : httpApi.apiEndpoint,
    });
    new CfnOutput(this, 'MigrateFunctionName', {
      description: 'Invoke once after each deploy that adds migrations.',
      value: migrateFunction.functionName,
    });
    new CfnOutput(this, 'DatabaseSecretName', { value: dbSecret.secretName });
    new CfnOutput(this, 'EmailRelaySecretName', {
      description: 'Put the Resend API key here by hand (see infra/README.md).',
      value: emailRelay.secret.secretName,
    });
  }
}

/**
 * A VPC endpoint policy statement: only these functions' roles, in this account, may make these
 * calls on these resources in this account (R21.9 review, Round 23 S5).
 */
function ownAccountEndpointStatement(
  account: string,
  actions: string[],
  resources: string[],
  callers: readonly lambda.Function[],
): iam.PolicyStatement {
  const roleArns = callers.map((fn) => {
    if (fn.role === undefined) throw new Error(`${fn.node.id} has no role.`);
    return fn.role.roleArn;
  });
  return new iam.PolicyStatement({
    principals: [new iam.AnyPrincipal()],
    actions,
    resources,
    conditions: {
      StringEquals: { 'aws:PrincipalAccount': account, 'aws:ResourceAccount': account },
      ArnEquals: { 'aws:PrincipalArn': roleArns },
    },
  });
}

/** Shown in place of a blocked message or answer; the web app then offers the plain form. */
export const GUARDRAIL_BLOCKED_MESSAGE =
  "This message can't be processed. Please use the request form.";

/**
 * R17.5 (released in 0.11.0): harmful-content filters on both sides and the
 * prompt-attack filter on input. No PII policy: the Veteran's text is not masked.
 */
export const GUARDRAIL_CONTENT_FILTERS: readonly bedrock.CfnGuardrail.ContentFilterConfigProperty[] =
  [
    ...(['HATE', 'INSULTS', 'SEXUAL', 'VIOLENCE', 'MISCONDUCT'] as const).map((type) => ({
      type,
      inputStrength: 'MEDIUM',
      outputStrength: 'MEDIUM',
    })),
    // Bedrock accepts only NONE on output for this filter.
    { type: 'PROMPT_ATTACK', inputStrength: 'HIGH', outputStrength: 'NONE' },
  ];

/** JSON with object keys sorted at every depth, so key order never changes the text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/**
 * A short hash of the guardrail configuration, carried in its version's description. R17.x
 * (contributor's call, D-064): canonical JSON, so reordering keys never replaces the version.
 */
export function guardrailFingerprint(props: bedrock.CfnGuardrailProps): string {
  return createHash('sha256').update(canonicalJson(props)).digest('hex').slice(0, 16);
}

/**
 * The guardrail and a numbered version of it. A version is a fixed snapshot that CloudFormation
 * replaces only when its description changes, so the description carries a hash of the config.
 */
function inferenceGuardrail(
  stack: Stack,
  environment: string,
): { guardrailId: string; guardrailVersion: string; guardrailArn: string } {
  // No PII masking on synthetic STAGING: there is no real Veteran data to mask (R17.5, contributor's
  // call, accepted under D-064). Revisit before any real data.
  const guardrailProps: bedrock.CfnGuardrailProps = {
    name: `suas-${environment}-inference`,
    description: 'SUAS STAGING intake and catalog extraction (R17.5, D-064).',
    blockedInputMessaging: GUARDRAIL_BLOCKED_MESSAGE,
    blockedOutputsMessaging: GUARDRAIL_BLOCKED_MESSAGE,
    contentPolicyConfig: { filtersConfig: [...GUARDRAIL_CONTENT_FILTERS] },
  };
  const guardrail = new bedrock.CfnGuardrail(stack, 'InferenceGuardrail', guardrailProps);
  const version = new bedrock.CfnGuardrailVersion(stack, 'InferenceGuardrailVersion', {
    guardrailIdentifier: guardrail.attrGuardrailId,
    description: `Config ${guardrailFingerprint(guardrailProps)}`,
  });
  return {
    guardrailId: guardrail.attrGuardrailId,
    guardrailVersion: version.attrVersion,
    guardrailArn: guardrail.attrGuardrailArn,
  };
}

/** The API's regional custom domain with its DNS-validated certificate. */
function apiCustomDomain(
  stack: Stack,
  hostname: string,
  zone: route53.IHostedZone,
): apigw.DomainName {
  const certificate = new acm.Certificate(stack, 'ApiCertificate', {
    domainName: hostname,
    validation: acm.CertificateValidation.fromDns(zone),
  });
  return new apigw.DomainName(stack, 'ApiDomain', {
    domainName: hostname,
    certificate,
    securityPolicy: apigw.SecurityPolicy.TLS_1_2,
  });
}

/** Created after the stage so construct (and template) order stays as before. */
function apiAlias(
  stack: Stack,
  hostname: string,
  zone: route53.IHostedZone,
  domain: apigw.DomainName,
): void {
  new route53.ARecord(stack, 'ApiAlias', {
    zone,
    recordName: hostname,
    target: route53.RecordTarget.fromAlias(
      new route53Targets.ApiGatewayv2DomainProperties(
        domain.regionalDomainName,
        domain.regionalHostedZoneId,
      ),
    ),
  });
}

/**
 * R16.2 (released in SUAS-specs 0.11.0): every route that issues a sign-in challenge, the
 * JSON API and the `/app` HTML form (src/http/routes/auth.ts, src/http/routes/ui.ts).
 */
const EARLY_ACCESS_CHALLENGE_PATHS = ['/api/v0/auth/challenges', '/app/auth/challenges'] as const;

/**
 * `-c earlyAccess=true` (R16.1, R16.2; R21.2): every given function, the relay included since it
 * re-checks recipients, gets SUAS_EARLY_ACCESS=enabled. The API has only `$default`, so each
 * challenge route is added explicitly to carry a throttle.
 */
function earlyAccess(
  httpApi: apigw.HttpApi,
  stage: apigw.HttpStage,
  integration: apigw.HttpRouteIntegration,
  functions: readonly lambda.Function[],
  relay: lambda.Function,
  throttle: EnvironmentConfig['earlyAccessThrottle'],
): void {
  for (const fn of functions) fn.addEnvironment('SUAS_EARLY_ACCESS', 'enabled');
  // The relay opens its allowlist only with SUAS_ENV=STAGING too (owner review on #363).
  relay.addEnvironment('SUAS_ENV', 'STAGING');
  // Best-effort defence in depth: the app answers 404 to percent-encoded auth paths that could
  // miss these edge routes, and enforces its own per-minute and daily limits behind them.
  const setting = {
    ThrottlingRateLimit: throttle.rateLimit,
    ThrottlingBurstLimit: throttle.burstLimit,
  };
  const routeSettings: Record<string, typeof setting> = {};
  for (const path of EARLY_ACCESS_CHALLENGE_PATHS) {
    const routes = httpApi.addRoutes({ path, methods: [apigw.HttpMethod.POST], integration });
    routeSettings[`POST ${path}`] = setting;
    // A stage's route settings name routes that must already exist.
    for (const route of routes) stage.node.addDependency(route);
  }
  const cfnStage = stage.node.defaultChild as apigw.CfnStage;
  cfnStage.addPropertyOverride('RouteSettings', routeSettings);
}
