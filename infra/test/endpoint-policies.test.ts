/**
 * Round 23 S5: the S3 and Lambda VPC endpoints serve only the API and job worker, on this
 * account's assets bucket and relay functions, so code in the VPC cannot send data elsewhere.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { synthesize, type Synthesized } from './helpers.js';

type Resource = { Type: string; Properties?: Record<string, any> };
type Template = Synthesized['backend'];
type Statement = Record<string, any>;
const resourcesOf = (t: Template): Record<string, Resource> =>
  t.toJSON().Resources as Record<string, Resource>;
const ofType = (t: Template, type: string): Array<[string, Resource]> =>
  Object.entries(resourcesOf(t)).filter(([, r]) => r.Type === type);
const endpointStatements = (t: Template, service: 's3' | 'lambda'): Statement[] => {
  const endpoint = ofType(t, 'AWS::EC2::VPCEndpoint').find(([, r]) =>
    new RegExp(`\\.${service}"`).test(JSON.stringify(r.Properties?.ServiceName)),
  );
  return (endpoint?.[1].Properties?.PolicyDocument?.Statement ?? []) as Statement[];
};
/** The logical id each `Fn::GetAtt` names, for a value or list of values. */
const logicalIds = (values: unknown): string[] =>
  [values]
    .flat()
    .map((value) => String(/"Fn::GetAtt":\["(\w+)"/.exec(JSON.stringify(value))?.[1]))
    .sort();
const roleOf = (t: Template, handler: string): string =>
  String(
    ofType(t, 'AWS::Lambda::Function').find(([, fn]) => fn.Properties?.Handler === handler)?.[1]
      .Properties?.Role['Fn::GetAtt'][0],
  );
const functionId = (t: Template, handler: string): string =>
  String(
    ofType(t, 'AWS::Lambda::Function').find(([, fn]) => fn.Properties?.Handler === handler)?.[0],
  );

/** Both endpoints: Principal any, but only this account's API and job worker roles. */
const expectOwnCallers = (t: Template, statement: Statement | undefined): void => {
  expect(statement).toMatchObject({
    Effect: 'Allow',
    Principal: { AWS: '*' },
    Condition: {
      StringEquals: {
        'aws:PrincipalAccount': { Ref: 'AWS::AccountId' },
        'aws:ResourceAccount': { Ref: 'AWS::AccountId' },
      },
    },
  });
  expect(logicalIds(statement?.Condition?.ArnEquals?.['aws:PrincipalArn'])).toEqual(
    [roleOf(t, 'run.sh'), roleOf(t, 'job-worker.handler')].sort(),
  );
};

let base: Synthesized;
let full: Synthesized;
beforeAll(() => {
  base = synthesize();
  full = synthesize({
    vaSandbox: 'true',
    modelInference: 'bedrock',
    bedrockModelId: 'qwen.qwen3-32b-v1:0',
  });
});

describe('S3 gateway endpoint policy', () => {
  it('allows only object reads, writes, deletes and listing on the assets bucket', () => {
    for (const t of [base.backend, full.backend]) {
      const statements = endpointStatements(t, 's3');
      expect(statements).toHaveLength(1);
      const [statement] = statements;
      expectOwnCallers(t, statement);
      expect([statement?.Action].flat().sort()).toEqual([
        's3:DeleteObject',
        's3:GetObject',
        's3:ListBucket',
        's3:PutObject',
      ]);
      const [bucketId] = ofType(t, 'AWS::S3::Bucket')
        .map(([id]) => id)
        .filter((id) => id.startsWith('AssetsBucket'));
      const resources = [statement?.Resource].flat();
      expect(resources).toHaveLength(2);
      // The bucket itself (for ListBucket) and its objects, nothing else.
      for (const resource of resources) expect(JSON.stringify(resource)).toContain(bucketId);
      expect(JSON.stringify(resources)).toContain('/*');
    }
  });
});

describe('Lambda interface endpoint policy', () => {
  it('allows invoking only the email relay when no other relay is built', () => {
    const [statement, ...others] = endpointStatements(base.backend, 'lambda');
    expect(others).toHaveLength(0);
    expectOwnCallers(base.backend, statement);
    expect(statement?.Action).toBe('lambda:InvokeFunction');
    expect(logicalIds(statement?.Resource)).toEqual([
      functionId(base.backend, 'email-relay.handler'),
    ]);
  });

  it('adds the VA verify function and inference relay only when they are built', () => {
    const t = full.backend;
    const [statement, ...others] = endpointStatements(t, 'lambda');
    expect(others).toHaveLength(0);
    expectOwnCallers(t, statement);
    const relays = ['email-relay.handler', 'va-verify.handler', 'inference-relay.handler'].map(
      (handler) => functionId(t, handler),
    );
    expect(relays).not.toContain('undefined');
    expect(logicalIds(statement?.Resource)).toEqual(relays.sort());
  });
});
