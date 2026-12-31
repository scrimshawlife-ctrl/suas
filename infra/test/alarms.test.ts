/**
 * Round 23 S6: service-metric alarms on the HTTP API, the API and job worker functions and the
 * database, each on the real AWS metric and dimensions. staging.test.ts checks that every alarm
 * notifies the alarm topic.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { synthesize, type Synthesized } from './helpers.js';

type Resource = { Type: string; Properties?: Record<string, any> };
type Template = Synthesized['backend'];
const ofType = (t: Template, type: string): Array<[string, Resource]> =>
  Object.entries(t.toJSON().Resources as Record<string, Resource>).filter(
    ([, r]) => r.Type === type,
  );
const alarm = (t: Template, idPrefix: string): Record<string, any> | undefined => {
  const matches = ofType(t, 'AWS::CloudWatch::Alarm').filter(([id]) => id.startsWith(idPrefix));
  expect(matches, idPrefix).toHaveLength(1);
  return matches[0]?.[1].Properties;
};
const idOf = (t: Template, type: string, predicate: (r: Resource) => boolean): string =>
  String(ofType(t, type).find(([, r]) => predicate(r))?.[0]);

let s: Synthesized;
beforeAll(() => {
  s = synthesize();
});

describe('service alarms', () => {
  it('alarms on one HTTP API 5xx in 5 minutes, on the API id and its $default stage', () => {
    const apiId = idOf(s.backend, 'AWS::ApiGatewayV2::Api', () => true);
    expect(alarm(s.backend, 'HttpApiServerErrorAlarm')).toMatchObject({
      Namespace: 'AWS/ApiGateway',
      MetricName: '5xx',
      Dimensions: [
        { Name: 'ApiId', Value: { Ref: apiId } },
        { Name: 'Stage', Value: '$default' },
      ],
      Statistic: 'Sum',
      Period: 300,
      Threshold: 1,
      EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    });
  });

  it('alarms on 3 errors and on any throttle of the API and job worker functions', () => {
    for (const [label, handler] of [
      ['Api', 'run.sh'],
      ['JobWorker', 'job-worker.handler'],
    ] as const) {
      const fnId = idOf(
        s.backend,
        'AWS::Lambda::Function',
        (r) => r.Properties?.Handler === handler,
      );
      const dimensions = [{ Name: 'FunctionName', Value: { Ref: fnId } }];
      expect(alarm(s.backend, `${label}ErrorsAlarm`)).toMatchObject({
        Namespace: 'AWS/Lambda',
        MetricName: 'Errors',
        Dimensions: dimensions,
        Statistic: 'Sum',
        Period: 300,
        Threshold: 3,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      });
      expect(alarm(s.backend, `${label}ThrottlesAlarm`)).toMatchObject({
        Namespace: 'AWS/Lambda',
        MetricName: 'Throttles',
        Dimensions: dimensions,
        Statistic: 'Sum',
        Period: 300,
        Threshold: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      });
    }
  });

  it('alarms on database free storage under 2 GiB and CPU above 80% for 15 minutes', () => {
    const dimensions = [
      {
        Name: 'DBInstanceIdentifier',
        Value: { Ref: idOf(s.backend, 'AWS::RDS::DBInstance', () => true) },
      },
    ];
    expect(alarm(s.backend, 'DatabaseFreeStorageAlarm')).toMatchObject({
      Namespace: 'AWS/RDS',
      MetricName: 'FreeStorageSpace',
      Dimensions: dimensions,
      Statistic: 'Minimum',
      Threshold: 2 * 1024 ** 3,
      ComparisonOperator: 'LessThanThreshold',
    });
    expect(alarm(s.backend, 'DatabaseCpuAlarm')).toMatchObject({
      Namespace: 'AWS/RDS',
      MetricName: 'CPUUtilization',
      Dimensions: dimensions,
      Statistic: 'Average',
      Period: 300,
      EvaluationPeriods: 3,
      Threshold: 80,
      ComparisonOperator: 'GreaterThanThreshold',
    });
  });
});
