/**
 * The VA verify function (VA_CONFIRMATION_FLOW W9 item 4; R21.6), outside the VPC with no database
 * access. Its role reads only the externally owned secret its required ARN parameter names.
 */

import { CfnParameter, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import type { VaEnvironment } from '../../src/identity/va-confirmation.js';

export interface VaVerifyProps {
  readonly code: lambda.Code;
  readonly logRetention: logs.RetentionDays;
  /** SUAS_ENV: the function refuses outside STAGING. */
  readonly suasEnv: 'STAGING';
  /** The VA environment; the function's SUAS_VA_CONFIRMATION_TARGET is it in lower case. */
  readonly environment: VaEnvironment;
}

// Sandbox and production keys are separate credentials (D035 §5), so each has its own parameter.
const SECRET_PARAMETERS = {
  SANDBOX: {
    id: 'VaSandboxSecretArn',
    name: '[A-Za-z0-9/_+=.@-]+',
    description: 'Existing LLC-owned VA sandbox secret ARN, in this account and region.',
  },
  PRODUCTION: {
    id: 'VaProductionSecretArn',
    name: 'va-production',
    description: 'Existing LLC-owned VA production secret ARN (suas/staging/va-production).',
  },
} as const satisfies Record<VaEnvironment, unknown>;

export class VaVerify extends Construct {
  readonly function: lambda.Function;
  readonly secretArn: string;
  readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: VaVerifyProps) {
    super(scope, id);

    // R14.5 option (b): ownership stays outside the app stack; disabling VA never deletes the key.
    const stack = Stack.of(this);
    const secret = SECRET_PARAMETERS[props.environment];
    this.secretArn = new CfnParameter(stack, secret.id, {
      type: 'String',
      description: secret.description,
      allowedPattern: `^arn:aws:secretsmanager:${stack.region}:[0-9]{12}:secret:suas/staging/${secret.name}-[A-Za-z0-9]{6}$`,
      constraintDescription: 'Use a complete same-region secret ARN under suas/staging/.',
    }).valueAsString;

    this.logGroup = new logs.LogGroup(this, 'Logs', {
      retention: props.logRetention,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // No managed policies and no VPC permissions: the role writes its log group and reads
    // its one secret, nothing else.
    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    this.logGroup.grantWrite(role);
    // The current version only: the function asks for AWSCURRENT by name, so a version that
    // put-secret-value replaced cannot be read with this role.
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [this.secretArn],
        conditions: {
          StringEquals: {
            'secretsmanager:VersionStage': 'AWSCURRENT',
            'aws:ResourceAccount': stack.account,
          },
        },
      }),
    );

    this.function = new lambda.Function(this, 'Function', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      code: props.code,
      handler: 'va-verify.handler',
      memorySize: 256,
      // Above the 10 s VA request bound plus the secret read, below the API's 18 s invoke bound.
      timeout: Duration.seconds(15),
      role,
      logGroup: this.logGroup,
      environment: {
        SUAS_ENV: props.suasEnv,
        SUAS_VA_CONFIRMATION_SECRET_ID: this.secretArn,
        SUAS_VA_CONFIRMATION_TARGET: props.environment.toLowerCase(),
      },
    });
  }
}
