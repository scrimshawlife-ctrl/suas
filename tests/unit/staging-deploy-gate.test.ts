/**
 * staging-deploy.yml's gate: before any job builds or reaches AWS, the deploy refuses a SHA that
 * is not a full commit on main and any deployment variable that is missing or malformed. Runs the
 * workflow's own shell blocks with bash, and checks the job graph that keeps AWS behind the gate.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const WORKFLOW = readFileSync(
  new URL('../../.github/workflows/staging-deploy-verified.yml', import.meta.url),
  'utf8',
);
const GATE_STEP = 'Require a commit on main and the deployment variables';

const ENTRY = readFileSync(
  new URL('../../.github/workflows/staging-deploy.yml', import.meta.url),
  'utf8',
);

// The lines of a job under `jobs:`, from `  <job>:` to the next job.
function jobLines(job: string): string[] {
  const lines = WORKFLOW.split('\n');
  const start = lines.indexOf(`  ${job}:`);
  const end = lines.findIndex((line, at) => at > start && /^ {2}\S/.test(line));
  return lines.slice(start, end === -1 ? undefined : end);
}
const JOBS = [...WORKFLOW.split('\njobs:\n')[1]!.matchAll(/^ {2}([\w-]+):$/gm)].map(
  ([, job]) => job!,
);

// The lines of a step, from its `- name:` to the next sibling step or job.
function stepLines(name: string, lines = WORKFLOW.split('\n')): string[] {
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  const indent = lines[start]!.indexOf('-');
  const end = lines.findIndex(
    (line, at) =>
      at > start && line.trim() !== '' && line.length - line.trimStart().length <= indent,
  );
  return lines.slice(start, end === -1 ? undefined : end);
}

// The step's `run:` command, or its `run: |` block dedented.
function runBlock(name: string, scope?: string[]): string {
  const lines = stepLines(name, scope);
  const inline = lines.find((line) => /^\s*run: [^|]/.test(line));
  if (inline) return inline.trim().slice('run: '.length);
  const body = lines.slice(lines.findIndex((line) => line.trim() === 'run: |') + 1);
  const indent = body[0]!.length - body[0]!.trimStart().length;
  return body.map((line) => line.slice(indent)).join('\n');
}

const repo = mkdtempSync(join(tmpdir(), 'suas-deploy-gate-'));
afterAll(() => rmSync(repo, { recursive: true, force: true }));
const git = (...args: string[]) =>
  spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], {
    encoding: 'utf8',
  }).stdout.trim();
git('init', '-q');
git('commit', '-q', '--allow-empty', '-m', 'main');
const ON_MAIN = git('rev-parse', 'HEAD');
git('update-ref', 'refs/remotes/origin/main', 'HEAD');
git('commit', '-q', '--allow-empty', '-m', 'not on main');
const OFF_MAIN = git('rev-parse', 'HEAD');

const ACCOUNT = '123456789012';
const VALID = {
  INPUT_SHA: ON_MAIN,
  AWS_ACCOUNT_ID: ACCOUNT,
  AWS_PLAN_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/suas-gha-staging-plan`,
  AWS_DEPLOY_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/suas-gha-staging-deploy`,
  SUAS_STAGING_API_ORIGIN: 'https://api.staging.example.org',
  SUAS_STAGING_WEB_ORIGIN: 'https://staging.example.org',
};

const gate = (overrides: Partial<typeof VALID>) =>
  spawnSync('bash', ['-e', '-c', runBlock(GATE_STEP)], {
    cwd: repo,
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: join(repo, 'github-output'),
      ...VALID,
      ...overrides,
    },
  }).status;

describe('staging-deploy.yml gate', () => {
  it('reads every variable it checks from the repository variables', () => {
    const step = stepLines(GATE_STEP).join('\n');
    for (const name of Object.keys(VALID).filter((key) => key !== 'INPUT_SHA')) {
      expect(step).toContain(`${name}: \${{ vars.${name} }}`);
    }
  });

  it('accepts a full SHA on main with every variable set', () => {
    expect(gate({})).toBe(0);
  });

  it.each<[string, Partial<typeof VALID>]>([
    ['a commit not on main', { INPUT_SHA: OFF_MAIN }],
    ['a branch name', { INPUT_SHA: 'main' }],
    // git resolves both to the commit on main; only the 40-lowercase-hex check refuses them.
    ['a short SHA on main', { INPUT_SHA: ON_MAIN.slice(0, 12) }],
    ['an uppercase SHA on main', { INPUT_SHA: ON_MAIN.toUpperCase() }],
    ['a role in another account', { AWS_DEPLOY_ROLE_ARN: 'arn:aws:iam::210987654321:role/x' }],
    ['no API origin', { SUAS_STAGING_API_ORIGIN: '' }],
    ['no web origin', { SUAS_STAGING_WEB_ORIGIN: '' }],
    ['a plain-http web origin', { SUAS_STAGING_WEB_ORIGIN: 'http://staging.example.org' }],
    ['a web origin with a path', { SUAS_STAGING_WEB_ORIGIN: 'https://staging.example.org/x' }],
    ['a script URL as web origin', { SUAS_STAGING_WEB_ORIGIN: 'javascript:alert(1)' }],
  ])('refuses %s', (_case, overrides) => {
    expect(gate(overrides)).not.toBe(0);
  });
});

describe('staging reusable workflow caller gate', () => {
  const valid = {
    CALLER_EVENT: 'workflow_dispatch',
    CALLER_REF: 'refs/heads/main',
    CALLER_REPOSITORY: 'octo/suas',
    CALLER_WORKFLOW: 'octo/suas/.github/workflows/staging-deploy.yml@refs/heads/main',
    DEPLOY_SCOPE: 'full',
  };
  const accepts = (overrides: Partial<typeof valid>) =>
    spawnSync('bash', ['-e', '-c', runBlock('Require the manual entry workflow on main')], {
      env: { ...valid, ...overrides },
    }).status === 0;
  it('uses issuer context, not caller-controlled inputs, for origin checks', () => {
    const step = stepLines('Require the manual entry workflow on main').join('\n');
    for (const [key, context] of Object.entries({
      CALLER_EVENT: 'event_name',
      CALLER_REF: 'ref',
      CALLER_REPOSITORY: 'repository',
      CALLER_WORKFLOW: 'workflow_ref',
    })) {
      expect(step).toContain(`${key}: \${{ github.${context} }}`);
    }
  });
  it('accepts only the manual entry on main and either supported scope', () => {
    expect(accepts({})).toBe(true);
    expect(accepts({ DEPLOY_SCOPE: 'web' })).toBe(true);
  });
  it.each<Partial<typeof valid>>([
    { CALLER_EVENT: 'push' },
    { CALLER_EVENT: 'pull_request' },
    { CALLER_REF: 'refs/heads/other' },
    { CALLER_WORKFLOW: 'octo/suas/.github/workflows/other.yml@refs/heads/main' },
    { CALLER_WORKFLOW: 'octo/suas/.github/workflows/staging-deploy.yml@refs/heads/other' },
    { CALLER_WORKFLOW: '' },
    { CALLER_WORKFLOW: 'fork/suas/.github/workflows/staging-deploy.yml@refs/heads/main' },
    { DEPLOY_SCOPE: 'anything' },
    { DEPLOY_SCOPE: '' },
  ])('rejects an invalid caller or scope: %j', (overrides) => {
    expect(accepts(overrides)).toBe(false);
  });
});

// Review 2026-12-01 (#364): the job graph and the plan/deploy steps around the gate. Each test
// fails if a gate dependency, an environment, a role or a step order were dropped from the YAML.
describe('staging reusable workflow jobs', () => {
  const needs = (job: string) =>
    (jobLines(job).find((line) => line.startsWith('    needs: ')) ?? '')
      .replace('    needs: ', '')
      .replace(/[[\]]/g, '')
      .split(', ')
      .filter(Boolean);
  const stepIndex = (job: string, text: string) =>
    jobLines(job).findIndex((line) => line.includes(text));

  it('runs the caller check as the first gate step, before checkout', () => {
    const steps = jobLines('gate').filter((line) => line.startsWith('      - '));
    expect(steps[0]).toBe('      - name: Require the manual entry workflow on main');
    expect(steps[1]).toContain('uses: actions/checkout@');
    expect(jobLines('gate')).toContain('      sha: ${{ steps.check.outputs.sha }}');
  });

  it('makes every other job wait for the gate, in the verify/build/plan/deploy order', () => {
    expect(JOBS).toEqual(['gate', 'verify', 'build', 'plan', 'deploy']);
    expect(needs('gate')).toEqual([]);
    expect(needs('verify')).toEqual(['gate']);
    expect(needs('build')).toEqual(['gate', 'verify']);
    expect(needs('plan')).toEqual(['gate', 'build']);
    expect(needs('deploy')).toEqual(['gate', 'plan']);
  });

  it('gives the OIDC token and AWS credentials only to the environment-gated jobs', () => {
    expect(WORKFLOW).toMatch(/^permissions:\n {2}contents: read\n\njobs:/m);
    const environments: Record<string, string> = {
      plan: '    environment: suas-synthetic-staging-plan',
      deploy: '      name: suas-synthetic-staging',
    };
    for (const job of JOBS) {
      const lines = jobLines(job);
      const gated = job in environments;
      expect(lines.includes('      id-token: write'), job).toBe(gated);
      expect(
        lines.some((line) => line.includes('aws-actions/configure-aws-credentials@')),
        job,
      ).toBe(gated);
      expect(
        lines.some((line) => line.startsWith('    environment:')),
        job,
      ).toBe(gated);
      if (gated) expect(lines, job).toContain(environments[job]);
    }
  });

  it.each([
    ['plan', 'AWS_PLAN_ROLE_ARN', 'cdk diff'],
    ['deploy', 'AWS_DEPLOY_ROLE_ARN', 'run: bash scripts/ci/staging-deploy.sh'],
  ])('%s assumes its own role and confirms the account before it acts', (job, role, action) => {
    expect(jobLines(job)).toContain(`          role-to-assume: \${{ vars.${role} }}`);
    const credentials = stepIndex(job, 'aws-actions/configure-aws-credentials@');
    const confirm = stepIndex(job, '- name: Confirm the target account');
    expect(credentials).toBeGreaterThan(0);
    expect(confirm).toBeGreaterThan(credentials);
    expect(stepIndex(job, action)).toBeGreaterThan(confirm);
  });

  it('builds, plans and deploys only the gate-checked commit', () => {
    expect(jobLines('gate')).toContain('          ref: main');
    for (const job of ['build', 'plan', 'deploy']) {
      const refs = jobLines(job).filter((line) => line.trim().startsWith('ref: '));
      expect(refs, job).toEqual(['          ref: ${{ needs.gate.outputs.sha }}']);
    }
    expect(jobLines('verify')).toContain('      ref: ${{ needs.gate.outputs.sha }}');
  });

  it('reads secrets only in the deploy step and takes no secret or credential input', () => {
    // workflow_call takes exactly the sha and scope inputs, and declares no secrets.
    const trigger = WORKFLOW.split('\non:\n')[1]!.split('\n\n')[0]!;
    expect(trigger.match(/^ {4}\S.*$/gm)).toEqual(['    inputs:']);
    expect(trigger.match(/^ {6}\S.*$/gm)).toEqual(['      sha:', '      scope:']);
    const deployStep = stepLines('Deploy, migrate and verify', jobLines('deploy')).join('\n');
    const uses = WORKFLOW.match(/secrets\.\w+/g);
    expect(uses).toEqual(['secrets.SUAS_STAGING_ALARM_EMAIL']);
    expect(deployStep).toContain('${{ secrets.SUAS_STAGING_ALARM_EMAIL }}');
    expect(jobLines('deploy')).toContain('      SCOPE: ${{ inputs.scope }}');
  });
});

describe('staging-deploy.yml entry', () => {
  it('is manual only, serialized, and forwards the SHA and scope to the gate', () => {
    const trigger = ENTRY.split('\non:\n')[1]!.split('\n\n')[0]!;
    expect(trigger.split('\n').filter((line) => /^ {2}\S/.test(line))).toEqual([
      '  workflow_dispatch:',
    ]);
    expect(trigger).toContain('        options: [full, web]');
    expect(ENTRY).toContain(
      'concurrency:\n  group: suas-synthetic-staging\n  cancel-in-progress: false\n',
    );
    expect(ENTRY).toContain(
      'with:\n      sha: ${{ inputs.sha }}\n      scope: ${{ inputs.scope }}\n',
    );
  });
});

// The plan and deploy steps run as GitHub runs them, with fake aws and node CLIs on PATH.
describe('plan and deploy steps', () => {
  const bin = mkdtempSync(join(tmpdir(), 'suas-deploy-bin-'));
  afterAll(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, 'aws'), '#!/bin/sh\necho "$FAKE_ACCOUNT"\n', { mode: 0o755 });
  writeFileSync(
    join(bin, 'node'),
    '#!/bin/sh\necho "$@" >"$ARGS_FILE"\necho "Stack Suas-Staging-Backend"\nexit "$CDK_STATUS"\n',
    { mode: 0o755 },
  );
  const run = (script: string, shell: string[], env: Record<string, string>) =>
    spawnSync('bash', [...shell, '-c', script], {
      cwd: bin,
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin`, ...env },
    });

  it.each(['plan', 'deploy'])('%s stops when the credentials are for another account', (job) => {
    const script = runBlock('Confirm the target account', jobLines(job));
    const env = { AWS_ACCOUNT_ID: ACCOUNT };
    expect(run(script, ['-e'], { ...env, FAKE_ACCOUNT: ACCOUNT }).status).toBe(0);
    expect(run(script, ['-e'], { ...env, FAKE_ACCOUNT: '210987654321' }).status).not.toBe(0);
  });

  it('plan diffs without a change set and fails when the diff fails', () => {
    const step = stepLines('Diff the assembly against STAGING', jobLines('plan'));
    // GitHub's `shell: bash` is `bash --noprofile --norc -eo pipefail`; the default has no pipefail.
    expect(step).toContain('        shell: bash');
    const script = runBlock('Diff the assembly against STAGING', jobLines('plan'));
    const env = { ARGS_FILE: join(bin, 'args'), GITHUB_STEP_SUMMARY: join(bin, 'summary') };
    expect(run(script, ['-eo', 'pipefail'], { ...env, CDK_STATUS: '0' }).status).toBe(0);
    expect(readFileSync(env.ARGS_FILE, 'utf8')).toMatch(
      / diff --app infra\/cdk\.out --no-change-set /,
    );
    expect(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toContain('Stack Suas-Staging-Backend');
    expect(run(script, ['-eo', 'pipefail'], { ...env, CDK_STATUS: '1' }).status).not.toBe(0);
  });
});
