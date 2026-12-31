/**
 * Service-metric alarms (Round 23 S6): API server errors, function errors and throttles, and
 * database storage and CPU. They complement the log-term alarms in backend-stack.ts and notify
 * through the same alarm topic.
 */

import { Duration } from 'aws-cdk-lib';
import type * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import type * as rds from 'aws-cdk-lib/aws-rds';
import type { Construct } from 'constructs';

const PERIOD = Duration.minutes(5);
const FUNCTION_ERRORS_THRESHOLD = 3;
const FREE_STORAGE_BYTES_THRESHOLD = 2 * 1024 ** 3;
const CPU_PERCENT_THRESHOLD = 80;
/** Three 5-minute periods: CPU must stay high for 15 minutes, so a burst does not page. */
const CPU_EVALUATION_PERIODS = 3;

export interface ServiceAlarmTargets {
  readonly stage: apigw.HttpStage;
  /** Label (for the logical id) to function: the API and the job worker. */
  readonly functions: Readonly<Record<string, lambda.IFunction>>;
  readonly database: rds.DatabaseInstance;
  /** Sends ALARM and OK transitions to the alarm topic. */
  readonly notify: (alarm: cloudwatch.Alarm) => void;
}

export function addServiceAlarms(scope: Construct, targets: ServiceAlarmTargets): void {
  const { stage, functions, database, notify } = targets;
  const alarm = (
    id: string,
    props: Omit<cloudwatch.AlarmProps, 'evaluationPeriods'> &
      Partial<Pick<cloudwatch.AlarmProps, 'evaluationPeriods'>>,
  ): void => {
    notify(
      new cloudwatch.Alarm(scope, id, {
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        ...props,
      }),
    );
  };

  // AWS/ApiGateway 5xx with the ApiId and Stage dimensions: any server error the API returns.
  alarm('HttpApiServerErrorAlarm', {
    alarmDescription: 'HTTP API: one or more 5xx responses in 5 minutes.',
    metric: stage.metricServerError({ statistic: 'Sum', period: PERIOD }),
    threshold: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
  });

  for (const [label, fn] of Object.entries(functions)) {
    alarm(`${label}ErrorsAlarm`, {
      alarmDescription: `${label}: ${String(FUNCTION_ERRORS_THRESHOLD)} or more invocation errors (crash or timeout) in 5 minutes.`,
      metric: fn.metricErrors({ statistic: 'Sum', period: PERIOD }),
      threshold: FUNCTION_ERRORS_THRESHOLD,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    });
    alarm(`${label}ThrottlesAlarm`, {
      alarmDescription: `${label}: one or more invocations throttled at its reserved concurrency in 5 minutes.`,
      metric: fn.metricThrottles({ statistic: 'Sum', period: PERIOD }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    });
  }

  alarm('DatabaseFreeStorageAlarm', {
    alarmDescription: 'Database: free storage fell below 2 GiB.',
    metric: database.metricFreeStorageSpace({ statistic: 'Minimum', period: PERIOD }),
    threshold: FREE_STORAGE_BYTES_THRESHOLD,
    comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
  });
  alarm('DatabaseCpuAlarm', {
    alarmDescription: `Database: CPU above ${String(CPU_PERCENT_THRESHOLD)}% for 15 minutes.`,
    metric: database.metricCPUUtilization({ statistic: 'Average', period: PERIOD }),
    threshold: CPU_PERCENT_THRESHOLD,
    evaluationPeriods: CPU_EVALUATION_PERIODS,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
  });
}
