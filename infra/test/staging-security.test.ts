import { readFileSync } from 'node:fs';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { CfnInclude } from 'aws-cdk-lib/cloudformation-include';
import { describe, expect, it } from 'vitest';
import { synthesize } from './helpers.js';

const file = new URL('../bootstrap/cfn-execution-policy.yaml', import.meta.url).pathname;
const DEFAULTS = { StagingRegion: 'us-west-2', ModelInference: 'disabled' };
// R14.x region-restricted layout (suas #360) with R17 Bedrock; contributor proposals, not released.
const EAST2_BEDROCK = { StagingRegion: 'us-east-2', ModelInference: 'bedrock' };
// Review 2026-12-01 (#364): Bedrock in the default Region too, so no grant hard-codes us-east-2.
const WEST2_BEDROCK = { StagingRegion: 'us-west-2', ModelInference: 'bedrock' };
const BEDROCK_MATRIX = [EAST2_BEDROCK, WEST2_BEDROCK];

/** Each bootstrap policy's statements for these parameters, with `Fn::If` statements resolved. */
function loadPolicies(parameters: Record<string, string>) {
  const stack = new Stack(new App(), 'PolicyTest');
  new CfnInclude(stack, 'BootstrapPolicies', {
    templateFile: file,
    parameters: {
      StagingApiHostname: 'api.staging.example.org',
      StagingWebHostname: 'staging.example.org',
      ...parameters,
    },
  });
  const on: Record<string, boolean> = { BedrockInference: parameters.ModelInference === 'bedrock' };
  const resolve = (s: any) => (s['Fn::If'] ? s['Fn::If'][on[s['Fn::If'][0]] ? 1 : 2] : s);
  const byName: Record<string, any[]> = Object.fromEntries(
    Object.values<any>(Template.fromStack(stack).toJSON().Resources).map((p) => [
      p.Properties.ManagedPolicyName,
      p.Properties.PolicyDocument.Statement.map(resolve).filter(
        (s: any) => s.Ref !== 'AWS::NoValue',
      ),
    ]),
  );
  return { byName, statements: Object.values(byName).flat() };
}

const { statements } = loadPolicies(DEFAULTS);
const actions = (s: { Action: string | string[] }): string[] => [s.Action].flat();

describe('staging privilege boundary', () => {
  it('allows CloudFront creation without widening existing-resource actions', () => {
    const grants = statements.filter(
      (s) => s.Effect === 'Allow' && actions(s).includes('cloudfront:CreateDistribution'),
    );
    expect(grants).toHaveLength(1);
    expect(grants[0].Resource).toBe('*');
    expect(actions(grants[0]).sort()).toEqual([
      'cloudfront:CreateCachePolicy',
      'cloudfront:CreateDistribution',
      'cloudfront:CreateOriginAccessControl',
      'cloudfront:CreateResponseHeadersPolicy',
    ]);
    expect(statements.flatMap(actions)).not.toContain('cloudfront:CreateDistributionWithTags');
    for (const action of [
      'cloudfront:UpdateDistribution',
      'cloudfront:DeleteDistribution',
      'cloudfront:TagResource',
      'cloudfront:UpdateResponseHeadersPolicy',
      'cloudfront:DeleteResponseHeadersPolicy',
    ]) {
      const scoped = statements.filter((s) => s.Effect === 'Allow' && actions(s).includes(action));
      expect(scoped.length).toBeGreaterThan(0);
      for (const grant of scoped) expect(grant.Resource).not.toBe('*');
    }
  });
  it('bounds every certificate-request path by exact domains, DNS, region and public issuance', () => {
    const grants = statements.filter(
      (s) => s.Effect === 'Allow' && actions(s).includes('acm:RequestCertificate'),
    );
    expect(grants).toHaveLength(1);
    const grant = grants[0];
    expect(grant.Resource).toBe('*');
    expect(actions(grant)).toEqual(['acm:RequestCertificate']);
    expect(grant.Condition).toEqual({
      StringEquals: {
        'aws:RequestedRegion': ['us-west-2', 'us-east-1'],
        'acm:ValidationMethod': 'DNS',
      },
      'ForAllValues:StringEquals': {
        'acm:DomainNames': ['api.staging.example.org', 'staging.example.org'],
      },
      Null: { 'acm:DomainNames': 'false', 'acm:CertificateAuthority': 'true' },
    });
    // Evaluate these supported condition operators against representative request contexts.
    const accepts = (context: Record<string, string | string[]>) =>
      Object.entries(grant.Condition.StringEquals).every(([key, values]) =>
        [values].flat().includes(context[key]),
      ) &&
      Object.entries(grant.Condition.Null).every(
        ([key, absent]) => (context[key] === undefined) === (absent === 'true'),
      ) &&
      Object.entries(grant.Condition['ForAllValues:StringEquals']).every(([key, values]) =>
        [context[key] ?? []].flat().every((value) => [values].flat().includes(value)),
      );
    const request = {
      'aws:RequestedRegion': 'us-east-1',
      'acm:ValidationMethod': 'DNS',
      'acm:DomainNames': ['staging.example.org'],
    };
    expect(accepts(request)).toBe(true);
    expect(
      accepts({
        ...request,
        'aws:RequestedRegion': 'us-west-2',
        'acm:DomainNames': ['api.staging.example.org'],
      }),
    ).toBe(true);
    for (const names of [
      ['foreign.example.org'],
      ['staging.example.org', 'foreign.example.org'],
      ['*.example.org'],
    ]) {
      expect(accepts({ ...request, 'acm:DomainNames': names })).toBe(false);
    }
    expect(accepts({ 'aws:RequestedRegion': 'us-east-1', 'acm:ValidationMethod': 'DNS' })).toBe(
      false,
    );
    expect(
      accepts({
        ...request,
        'acm:CertificateAuthority':
          'arn:aws:acm-pca:us-east-1:123456789012:certificate-authority/test',
      }),
    ).toBe(false);
    expect(accepts({ ...request, 'acm:ValidationMethod': 'EMAIL' })).toBe(false);
    expect(accepts({ ...request, 'aws:RequestedRegion': 'eu-west-1' })).toBe(false);
  });
  it('keeps the original execution policy description so an existing bootstrap updates in place', () => {
    // IAM cannot change a managed policy's description, so CloudFormation must replace the policy
    // when it changes, and a policy with a fixed name cannot be replaced. Accounts bootstrapped
    // before #361 have this description (read back on 2026-12-02).
    const resource = readFileSync(file, 'utf8').split(/^  SuasCdkExecutionPolicy:$/m)[1]!;
    const properties = resource.split(/^      PolicyDocument:$/m)[0]!;
    expect(properties).toContain('ManagedPolicyName: SuasCdkExecution\n');
    expect(properties).toMatch(
      /^      Description: Permissions CloudFormation uses to create the SUAS synthetic-STAGING stacks$/m,
    );
  });
  it('keeps policies within IAM size limits and contains no CloudFormation YAML aliases', () => {
    for (const parameters of [DEFAULTS, ...BEDROCK_MATRIX]) {
      const policies = Object.values(loadPolicies(parameters).byName);
      expect(policies).toHaveLength(4);
      for (const Statement of policies) {
        const document = { Version: '2012-10-17', Statement };
        expect(JSON.stringify(document).length).toBeLessThanOrEqual(6144);
      }
    }
    expect(readFileSync(file, 'utf8')).not.toMatch(/[&*]id\d+/);
  });
  it.each([DEFAULTS, ...BEDROCK_MATRIX])(
    'does not grant whole services or unbounded role creation (%j)',
    (parameters) => {
      for (const statement of loadPolicies(parameters).statements.filter(
        (s) => s.Effect === 'Allow',
      )) {
        for (const action of actions(statement)) expect(action).not.toMatch(/^(\*|[^:]+:\*)$/);
        if (actions(statement).includes('iam:CreateRole')) {
          expect(JSON.stringify(statement.Resource)).toContain('role/Suas-');
          expect(JSON.stringify(statement.Condition)).toContain('iam:PermissionsBoundary');
          expect(JSON.stringify(statement.Condition)).toContain('SuasStagingRuntimeBoundary');
        }
      }
    },
  );
  it.each(['iam:PutRolePolicy', 'iam:AttachRolePolicy', 'iam:UpdateAssumeRolePolicy'])(
    'requires the approved existing boundary on every allow path for %s',
    (action) => {
      const grants = statements.filter((s) => s.Effect === 'Allow' && actions(s).includes(action));
      expect(grants.length).toBeGreaterThan(0);
      for (const grant of grants) {
        // ArnEquals fails when the existing boundary is missing or differs; IfExists would not.
        expect(grant.Condition?.ArnEquals?.['iam:PermissionsBoundary']).toEqual({
          'Fn::Sub':
            'arn:${AWS::Partition}:iam::${AWS::AccountId}:policy/SuasStagingRuntimeBoundary',
        });
        expect(grant.Resource).toEqual({
          'Fn::Sub': 'arn:${AWS::Partition}:iam::${AWS::AccountId}:role/Suas-*',
        });
      }
    },
  );
  it('requires the actual owner account and supported region on every S3 allow', () => {
    const grants = statements.filter(
      (s) => s.Effect === 'Allow' && actions(s).some((action) => action.startsWith('s3:')),
    );
    expect(grants.length).toBeGreaterThan(0);
    for (const grant of grants) {
      // A matching bucket-name prefix, including an account ID, is not ownership evidence.
      expect(grant.Condition?.StringEquals?.['s3:ResourceAccount']).toEqual({
        Ref: 'AWS::AccountId',
      });
      expect(grant.Condition?.StringEquals?.['aws:RequestedRegion']).toEqual([
        'us-west-2',
        'us-east-1',
      ]);
    }
  });
  it('explicitly denies removing, replacing or editing the runtime boundary', () => {
    const denied = statements.filter((s) => s.Effect === 'Deny');
    for (const action of [
      'iam:DeleteRolePermissionsBoundary',
      'iam:PutRolePermissionsBoundary',
      'iam:CreatePolicyVersion',
      'iam:SetDefaultPolicyVersion',
    ]) {
      expect(denied.some((s) => actions(s).includes(action))).toBe(true);
    }
    expect(
      JSON.stringify(denied.find((s) => s.Sid === 'CannotReplaceBoundary').Condition),
    ).toContain('ArnNotEquals');
  });
  it('applies the boundary to every generated role, including CDK helper roles', () => {
    const s = synthesize({ deploymentPipeline: 'true', vaSandbox: 'true' });
    let count = 0;
    for (const template of [s.dns, s.webCert, s.backend, s.web]) {
      for (const role of Object.values(template.findResources('AWS::IAM::Role'))) {
        count++;
        expect(JSON.stringify(role.Properties.PermissionsBoundary)).toContain(
          'SuasStagingRuntimeBoundary',
        );
      }
    }
    expect(count).toBeGreaterThan(5);
    const parameters = s.backend.toJSON().Parameters;
    expect(parameters.AlarmEmail.NoEcho).toBe(true);
    expect(parameters.AlarmEmail).not.toHaveProperty('Default');
    expect(parameters.VaSandboxSecretArn).not.toHaveProperty('Default');
    s.backend.resourceCountIs('AWS::SNS::Topic', 1);
    s.backend.resourceCountIs('AWS::SNS::Subscription', 1);
    const topicPolicies = Object.values(s.backend.findResources('AWS::SNS::TopicPolicy'));
    expect(topicPolicies).toHaveLength(1);
    const publish = topicPolicies[0]!.Properties.PolicyDocument.Statement.find(
      (statement: { Principal?: { Service?: string } }) =>
        statement.Principal?.Service === 'cloudwatch.amazonaws.com',
    );
    expect(publish.Action).toBe('sns:Publish');
    expect(JSON.stringify(publish.Condition.StringEquals)).toContain('aws:SourceAccount');
    expect(JSON.stringify(publish.Condition.ArnLike)).toContain('alarm:Suas-');
  });
  it('scopes secret grants to the names CloudFormation actually generates', () => {
    // An unnamed AWS::SecretsManager::Secret is named `<first 27 characters of its logical
    // id>-<12 random>`, with no stack prefix (read back from the region-restricted account,
    // 2026-12-02). A grant on `Suas-Staging-Backend-*` matches none of them.
    const secretArn = (pattern: string) =>
      `arn:\${AWS::Partition}:secretsmanager:*:\${AWS::AccountId}:secret:${pattern}`;
    const sampleArn = (logicalId: string) =>
      secretArn(`${logicalId.slice(0, 27)}-AbCdEfGhIjKl-XyZ123`);
    const globMatches = (glob: string, value: string) =>
      new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(
        value,
      );
    const patterns = (statement: any): string[] =>
      [statement.Resource].flat().map((r: any) => (typeof r === 'string' ? r : r['Fn::Sub']));

    for (const parameters of [DEFAULTS, ...BEDROCK_MATRIX]) {
      const { byName, statements: all } = loadPolicies(parameters);
      const generated = all.filter((s) => s.Sid === 'GeneratedSecrets');
      expect(generated).toHaveLength(1);
      const boundary = byName.SuasStagingRuntimeBoundary!;
      const relayRuntime = boundary.find((s) => s.Sid === 'RuntimeSecrets');
      const inVpcRuntime = boundary.find((s) => s.Sid === 'RuntimeSecretsInVpc');
      // R21.9: the in-VPC functions only ever call GetSecretValue (src/aws/runtime-secrets.ts).
      expect([inVpcRuntime?.Action].flat()).toEqual(['secretsmanager:GetSecretValue']);
      const runtime = { Resource: [...patterns(relayRuntime), ...patterns(inVpcRuntime)] };
      for (const pattern of [...patterns(generated[0]), ...patterns(runtime)]) {
        expect(pattern).not.toMatch(/secret:\*?$/);
      }

      const s = synthesize({ deploymentPipeline: 'true', vaSandbox: 'true' });
      const secrets = s.backend.findResources('AWS::SecretsManager::Secret');
      expect(Object.keys(secrets).length).toBeGreaterThanOrEqual(5);
      for (const [logicalId, secret] of Object.entries(secrets)) {
        expect(secret.Properties.Name).toBeUndefined();
        expect(patterns(generated[0]).some((p) => globMatches(p, sampleArn(logicalId)))).toBe(true);
      }

      // The functions read the secrets their `*_SECRET_ID` variables name at run time (the email
      // relay; R21.9 for the in-VPC functions), so the boundary allows exactly those.
      const attachments = s.backend.findResources('AWS::SecretsManager::SecretTargetAttachment');
      const secretOf = (ref: string): string => attachments[ref]?.Properties.SecretId.Ref ?? ref;
      const readAtRunTime = new Set(
        Object.values<any>(s.backend.findResources('AWS::Lambda::Function')).flatMap((f) =>
          Object.entries<any>(f.Properties.Environment?.Variables ?? {})
            .filter(([name, value]) => name.endsWith('_SECRET_ID') && value?.Ref !== undefined)
            .map(([, value]) => secretOf(String(value.Ref))),
        ),
      );
      expect(readAtRunTime.size).toBeGreaterThanOrEqual(6);
      for (const id of Object.keys(secrets)) {
        const allowed = patterns(runtime).some((p) => globMatches(p, sampleArn(id)));
        expect(allowed, id).toBe(readAtRunTime.has(id));
      }
    }
  });
  it('lets CloudFormation resolve every SSM-typed stack parameter', () => {
    // CloudFormation reads an `AWS::SSM::Parameter::Value` parameter's default with the
    // execution role when it creates a change set. Every CDK stack has one, `BootstrapVersion`
    // (`/cdk-bootstrap/hnb659fds/version`); without a grant, every diff and deploy fails with
    // "not authorized to perform: ssm:GetParameters" (region-restricted account, 2026-12-03).
    const globMatches = (glob: string, value: string) =>
      new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(
        value,
      );
    const s = synthesize({ deploymentPipeline: 'true', vaSandbox: 'true' });
    const names = new Set<string>();
    for (const template of [s.dns, s.webCert, s.backend, s.web]) {
      for (const parameter of Object.values<any>(template.toJSON().Parameters ?? {})) {
        if (String(parameter.Type).startsWith('AWS::SSM::Parameter::Value')) {
          names.add(parameter.Default);
        }
      }
    }
    expect([...names].sort()).toEqual([
      '/cdk-bootstrap/hnb659fds/version',
      '/suas/staging/email-from',
      '/suas/staging/fixture-mailbox',
      '/suas/staging/fixture-registry',
    ]);

    for (const parameters of [DEFAULTS, ...BEDROCK_MATRIX]) {
      const { byName } = loadPolicies(parameters);
      const execution = ['SuasCdkExecution', 'SuasCdkServices', 'SuasCdkEdge'].flatMap(
        (name) => byName[name]!,
      );
      const readers = execution.filter(
        (st) => st.Effect === 'Allow' && actions(st).includes('ssm:GetParameters'),
      );
      const patterns = readers.flatMap((st) =>
        [st.Resource].flat().map((r: any) => (typeof r === 'string' ? r : r['Fn::Sub'])),
      );
      for (const name of names) {
        const arn = `arn:\${AWS::Partition}:ssm:${parameters.StagingRegion}:\${AWS::AccountId}:parameter${name}`;
        expect(
          patterns.some((p) => globMatches(p, arn)),
          `${name} under ${JSON.stringify(parameters)}`,
        ).toBe(true);
      }
      expect(patterns).not.toContain('*');
    }
  });
  it('grants the calls CloudFormation made while deploying the staging stacks', () => {
    // Each call was denied to the execution role on 2026-12-03, on Suas-Staging-Backend or on a
    // throwaway probe stack built from the same resource types under these policies.
    const acct = '${AWS::AccountId}';
    const calls: [string, string][] = [
      // Lambda code and layer content are fetched from the CDK assets bucket.
      [
        's3:GetObject',
        `arn:\${AWS::Partition}:s3:::cdk-hnb659fds-assets-${acct}-us-east-2/7b6dc467.zip`,
      ],
      [
        's3:GetObjectVersion',
        `arn:\${AWS::Partition}:s3:::cdk-hnb659fds-assets-${acct}-us-west-2/7b6dc467.zip`,
      ],
      [
        'lambda:GetRuntimeManagementConfig',
        `arn:\${AWS::Partition}:lambda:*:${acct}:function:Suas-Staging-Backend-EmailRelayFunction9CAE0345-uwDyvBRz4hNz`,
      ],
      [
        'lambda:PublishLayerVersion',
        `arn:\${AWS::Partition}:lambda:*:${acct}:layer:SiteFilesAwsCliLayer5D1C20DE`,
      ],
      [
        'lambda:DeleteLayerVersion',
        `arn:\${AWS::Partition}:lambda:*:${acct}:layer:SiteAssetsAwsCliLayerB2FA4609:1`,
      ],
      ['apigateway:TagResource', 'arn:${AWS::Partition}:apigateway:*::/apis/ye48gw9p52/stages'],
      // SNS authorizes subscription calls on the topic and on `<topic>:<subscription id>`.
      ['sns:Unsubscribe', `arn:\${AWS::Partition}:sns:*:${acct}:Suas-Staging-Alarms`],
      [
        'sns:Unsubscribe',
        `arn:\${AWS::Partition}:sns:*:${acct}:Suas-Staging-Alarms:2519316d-46a1-4dbb-86f3-f2ea446629ad`,
      ],
      [
        'sns:GetSubscriptionAttributes',
        `arn:\${AWS::Partition}:sns:*:${acct}:Suas-Staging-Alarms:2519316d-46a1-4dbb-86f3-f2ea446629ad`,
      ],
      [
        'logs:DescribeIndexPolicies',
        `arn:\${AWS::Partition}:logs:*:${acct}:log-group:Suas-Staging-Backend-ApiFunctionLogs0D7A2434-VagNYjsqng7k`,
      ],
      [
        'logs:DescribeResourcePolicies',
        `arn:\${AWS::Partition}:logs:*:${acct}:log-group:Suas-Staging-Backend-ApiFunctionLogs0D7A2434-VagNYjsqng7k`,
      ],
      ['iam:GetPolicy', `arn:\${AWS::Partition}:iam::${acct}:policy/SuasStagingRuntimeBoundary`],
      // API Gateway sets up a stage's access-log delivery with the caller's credentials. Without
      // these, a stage update fails part-way with "The settings for the Route with key ... does
      // not exist", and its rollback with "not authorized to perform: logs:CreateLogDelivery".
      ['logs:CreateLogDelivery', '*'],
      ['logs:UpdateLogDelivery', '*'],
      ['logs:DeleteLogDelivery', '*'],
      ['logs:GetLogDelivery', '*'],
      ['logs:ListLogDeliveries', '*'],
      [
        'iam:ListEntitiesForPolicy',
        `arn:\${AWS::Partition}:iam::${acct}:policy/SuasStagingRuntimeBoundary`,
      ],
    ];
    const globMatches = (glob: string, value: string) =>
      new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(
        value,
      );
    const grants = (statement: any, action: string, arn: string) =>
      statement.Effect === 'Allow' &&
      actions(statement).some((a) => globMatches(a, action)) &&
      [statement.Resource]
        .flat()
        .map((r: any) => (typeof r === 'string' ? r : r['Fn::Sub']))
        .some((r: string) => r === '*' || globMatches(r, arn));

    for (const parameters of [DEFAULTS, ...BEDROCK_MATRIX]) {
      const { byName } = loadPolicies(parameters);
      const execution = ['SuasCdkExecution', 'SuasCdkServices', 'SuasCdkEdge'].flatMap(
        (name) => byName[name]!,
      );
      for (const [action, arn] of calls) {
        expect(
          execution.some((s) => grants(s, action, arn)),
          `${action} on ${arn}`,
        ).toBe(true);
      }
      // The auto-delete helper reads the bucket tag under the runtime boundary.
      const site = `arn:\${AWS::Partition}:s3:::suas-staging-web-sitebucket397a1860-vszagofrqkha`;
      expect(
        byName.SuasStagingRuntimeBoundary!.some((s) => grants(s, 's3:GetBucketTagging', site)),
      ).toBe(true);
    }
  });
});

describe('region-restricted bootstrap and Bedrock grants', () => {
  const regionLists = (all: any[]) =>
    all
      .map((s) => s.Condition?.StringEquals?.['aws:RequestedRegion'])
      .filter((value) => Array.isArray(value));
  const guardrails = (region: string) => ({
    'Fn::Sub': `arn:\${AWS::Partition}:bedrock:${region}:\${AWS::AccountId}:guardrail/*`,
  });
  const bedrockOf = (all: any[]) =>
    all.filter((s: any) => actions(s).some((a) => a.startsWith('bedrock:')));

  it('defaults to the us-west-2 four-stack policies with no Bedrock grant', () => {
    const template = readFileSync(file, 'utf8');
    expect(template).toMatch(/StagingRegion:\n {4}Type: String\n {4}Default: us-west-2\n/);
    expect(template).toMatch(/ModelInference:\n {4}Type: String\n {4}Default: disabled\n/);
    expect(statements.flatMap(actions).filter((a) => a.startsWith('bedrock:'))).toEqual([]);
    for (const list of regionLists(statements)) expect(list).toEqual(['us-west-2', 'us-east-1']);
  });

  it('moves every regional grant to us-east-2 and keeps us-east-1 for edge services', () => {
    const east2 = loadPolicies({ ...DEFAULTS, StagingRegion: 'us-east-2' }).statements;
    expect(JSON.stringify(east2)).not.toContain('us-west-2');
    for (const list of regionLists(east2)) expect(list).toEqual(['us-east-2', 'us-east-1']);
  });

  // Review 2026-11-30 (#364): CloudFormation resolves Fn::Sub at deploy, so IAM sees the literal
  // rds.<region>.amazonaws.com form that the KMS kms:ViaService documentation uses.
  it.each(['us-east-2', 'us-west-2'])('scopes RDS key grants to rds.%s.amazonaws.com', (region) => {
    const { statements: all } = loadPolicies({ ...DEFAULTS, StagingRegion: region });
    const rds = all.find((s) => s.Sid === 'RdsEncryption');
    expect(rds.Condition.StringEquals['kms:ViaService']).toEqual({
      'Fn::Sub': `rds.${region}.amazonaws.com`,
    });
    expect(rds.Resource).toEqual({
      'Fn::Sub': `arn:\${AWS::Partition}:kms:${region}:\${AWS::AccountId}:key/*`,
    });
  });

  it.each(BEDROCK_MATRIX)(
    'bounds the relay to one on-demand model in the staging Region and staging guardrails (%j)',
    (parameters) => {
      const region = parameters.StagingRegion;
      expect(readFileSync(file, 'utf8')).toMatch(
        /BedrockModelId:\n {4}Type: String\n {4}Default: qwen\.qwen3-32b-v1:0\n/,
      );
      const boundary = loadPolicies(parameters).byName.SuasStagingRuntimeBoundary!;
      expect(bedrockOf(boundary)).toEqual([
        {
          Sid: 'InvokeFoundationModel',
          Effect: 'Allow',
          Action: 'bedrock:InvokeModel',
          // BedrockModelId keeps its default here, so CloudFormation fills it in at deploy.
          Resource: {
            'Fn::Sub': `arn:\${AWS::Partition}:bedrock:${region}::foundation-model/\${BedrockModelId}`,
          },
          Condition: { StringEquals: { 'aws:RequestedRegion': [region] } },
        },
        {
          Sid: 'ApplyGuardrail',
          Effect: 'Allow',
          Action: 'bedrock:ApplyGuardrail',
          Resource: guardrails(region),
          Condition: { StringEquals: { 'aws:RequestedRegion': region } },
        },
      ]);
      // The API's relay invoke comes from the existing staging grant, not a second statement.
      const invoke = boundary.filter((s: any) => actions(s).includes('lambda:InvokeFunction'));
      expect(invoke).toHaveLength(1);
      expect(invoke[0].Resource).toEqual({
        'Fn::Sub':
          'arn:${AWS::Partition}:lambda:*:${AWS::AccountId}:function:Suas-Staging-Backend-*',
      });
      expect(invoke[0].Condition.StringEquals['aws:RequestedRegion']).toEqual([
        region,
        'us-east-1',
      ]);
    },
  );

  // Review 2026-11-30 (#364): a cross-Region profile call needs Allow on the inference-profile
  // (or guardrail-profile) ARN as well as each destination model; no statement names a profile,
  // and the one model ARN is regional, not the global `bedrock:::` form, so the boundary denies it.
  it.each(BEDROCK_MATRIX)(
    'names no inference or guardrail profile in any Bedrock grant (%j)',
    (parameters) => {
      const bedrock = bedrockOf(loadPolicies(parameters).statements);
      expect(JSON.stringify(bedrock)).not.toMatch(/inference-profile|guardrail-profile|bedrock:::/);
      const invokes = bedrock.filter((s: any) =>
        actions(s).some((a) => /^bedrock:(\*|Invoke)/.test(a)),
      );
      expect(invokes.map((s: any) => [s.Action, s.Resource])).toEqual([
        [
          'bedrock:InvokeModel',
          {
            'Fn::Sub': `arn:\${AWS::Partition}:bedrock:${parameters.StagingRegion}::foundation-model/\${BedrockModelId}`,
          },
        ],
      ]);
    },
  );

  // Review 2026-11-24 (#364): the parameter is an allowlist, not a pattern, so the policy can
  // only ever name the one reviewed model; another id fails at CloudFormation parameter checks.
  it('allows exactly one Bedrock model id', () => {
    expect(readFileSync(file, 'utf8')).toMatch(
      /BedrockModelId:\n {4}Type: String\n {4}Default: qwen\.qwen3-32b-v1:0\n {4}AllowedValues:\n {6}- qwen\.qwen3-32b-v1:0\n {4}Description:/,
    );
    expect(readFileSync(file, 'utf8')).not.toMatch(
      /BedrockModelId:[^]*?AllowedPattern[^]*?Conditions:/,
    );
  });

  // Review 2026-11-24 (#364): no Bedrock grant, in any policy, reaches us-east-1 or any Region
  // but the staging one; the edge-service us-east-1 entries stay on non-Bedrock statements.
  it.each(BEDROCK_MATRIX)(
    'conditions every Bedrock statement on the staging Region alone (%j)',
    (parameters) => {
      const region = parameters.StagingRegion;
      const bedrock = bedrockOf(loadPolicies(parameters).statements);
      expect(bedrock.map((s: any) => s.Sid).sort()).toEqual([
        'ApplyGuardrail',
        'GuardrailCreate',
        'Guardrails',
        'InvokeFoundationModel',
      ]);
      const other = ['us-east-1', 'us-east-2', 'us-west-2'].filter((r) => r !== region);
      for (const statement of bedrock) {
        expect([statement.Condition.StringEquals['aws:RequestedRegion']].flat()).toEqual([region]);
        for (const r of other) expect(JSON.stringify(statement)).not.toContain(r);
      }
    },
  );

  // Review 2026-12-01 (#364): the Service Authorization Reference lists no guardrail resource type
  // for bedrock:CreateGuardrail (only optional automated-reasoning-policy and guardrail-profile), so
  // a guardrail/* ARN never matches it. '*' is kept for that one action, in the staging Region only.
  it.each(BEDROCK_MATRIX)('keeps Resource * only for CreateGuardrail (%j)', (parameters) => {
    const bedrock = bedrockOf(loadPolicies(parameters).statements);
    expect(bedrock.filter((s: any) => [s.Resource].flat().includes('*'))).toEqual([
      {
        Sid: 'GuardrailCreate',
        Effect: 'Allow',
        Action: 'bedrock:CreateGuardrail',
        Resource: '*',
        Condition: { StringEquals: { 'aws:RequestedRegion': parameters.StagingRegion } },
      },
    ]);
  });

  it.each(BEDROCK_MATRIX)(
    'lets CloudFormation manage only staging-Region guardrails (%j)',
    (parameters) => {
      const services = loadPolicies(parameters).byName.SuasCdkServices!;
      const region = { StringEquals: { 'aws:RequestedRegion': parameters.StagingRegion } };
      const manage = services.find((s: any) => s.Sid === 'Guardrails');
      expect(manage.Resource).toEqual(guardrails(parameters.StagingRegion));
      expect(manage.Condition).toEqual(region);
      expect([...actions(manage)].sort()).toEqual([
        'bedrock:CreateGuardrailVersion',
        'bedrock:DeleteGuardrail',
        'bedrock:GetGuardrail',
        'bedrock:ListTagsForResource',
        'bedrock:TagResource',
        'bedrock:UntagResource',
        'bedrock:UpdateGuardrail',
      ]);
    },
  );
});
