# SUAS infrastructure (AWS CDK)

TypeScript CDK app for the SUAS v1 STAGING environment in `us-west-2` by default (synthetic data only).
It follows `V1_PROJECT_PLAN.md` §6 in the SUAS-specs repository.

**Nothing has been deployed.** This app has only been synthesized and tested offline. A manual deploy
workflow now exists ([`staging-deploy.yml`](../.github/workflows/staging-deploy.yml), see "Deploy workflow" below);
its first run waits for the AWS foundation and the DNS decision
([`docs/runbooks/aws-staging-bootstrap.md`](../docs/runbooks/aws-staging-bootstrap.md)). There is no production
stack: production is gated by plan §7. The stack layout takes an environment config, so a
production set can be added later without restructuring.

## Safe by construction

- `npm run synth` runs the `aws-cdk` binary installed by `npm ci` (it does not call `npx`). Every `AWS_*` and `CDK_*` variable is removed, the metadata service
  and shared config files disabled, and `--no-lookups`. If anything tried to read from AWS, synth would
  fail rather than call it.
- No context lookup is used (`Vpc.fromLookup`, `HostedZone.fromLookup`, AMI lookups). The two availability
  zones come from `Fn::GetAZs`, resolved by CloudFormation. `cdk.context.json` is git-ignored.
- The account comes from `CDK_DEFAULT_ACCOUNT` at deploy time. The region is `us-west-2` unless the `region` context says otherwise.
  No account id, secret or key is committed. The one 12-digit number in the templates is the AWS-owned
  account that publishes the public Lambda Web Adapter layer; a test checks there are no others.

## Commands

Run `npm ci` at the repository root first: the Lambda code is bundled from the root `src/`, and the tests
validate configuration with the application's own validator. Then:

```sh
cd infra
npm ci
npm run check      # typecheck + vitest assertion tests + offline synth
npm run synth
```

Synth needs no Docker. esbuild bundles the Lambda code locally (see "Lambda package").

## Deploy workflow

[`staging-deploy.yml`](../.github/workflows/staging-deploy.yml) deploys one verified `main` commit, by manual
dispatch and environment approval. It synthesizes once with `npm run synth:deploy`, which is the offline synth
plus three things:

- the target account (`CDK_DEFAULT_ACCOUNT`), still with no credentials and no lookups;
- the build commit;
- `-c deploymentPipeline=true`, which adds the maintenance controls below.

The plain `npm run synth` output is unchanged.

| `DeploymentMode` | API function           | Job worker                            | Schedule |
| ---------------- | ---------------------- | ------------------------------------- | -------- |
| `maintenance`    | reserved concurrency 0 | reserved concurrency 0                | disabled |
| `api`            | its own reservation    | reserved concurrency 0                | disabled |
| `worker`         | its own reservation    | its own reservation (one manual pass) | disabled |
| `live`           | its own reservation    | its own reservation                   | enabled  |

"Its own reservation" is what the function has without the pipeline context: a fixed cap when the stack sets
one, otherwise none (`AWS::NoValue`). The modes never add or drop a cap. The deployment mode does not touch the
migrate function, so it keeps its own reservation in every mode. Every fixed cap still has to fit in the
account's Lambda concurrency limit.

The run takes these steps. A failure after mutation attempts maintenance recovery; failed recovery
is reported as `UNKNOWN`. Runner termination can prevent recovery. See the bootstrap runbook.

1. Quiesce the deployed backend on its own template, and wait for the longest timeout among the functions it
   throttles.
2. Deploy the new backend in `maintenance`.
3. Invoke the migrate function and require the build's schema and pins.
4. Switch to `api` and check health.
5. Switch to `worker` and require one worker pass.
6. Switch to `live`, deploy the web stack, and run `npm run test:e2e:staging:public`.

Pipeline web uploads put hashed `assets/*` first, with immutable caching, and never prune them, so a browser
holding the previous `index.html` keeps working. `index.html` and the root files revalidate on every request.

Bootstrap, OIDC roles and parameters: [`docs/runbooks/aws-staging-bootstrap.md`](../docs/runbooks/aws-staging-bootstrap.md).

## Context values

Pass with `-c name=value` (or in `cdk.json`). Defaults are the values the user confirmed on 2026-11-05.

| Context                    | Default                                                     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rootDomain`               | `suasqrf.com`                                               | Domain of the hosted zone                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `webHostname`              | `staging.suasqrf.com`                                       | Web app (CloudFront)                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `apiHostname`              | `api.staging.suasqrf.com`                                   | HTTP API                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `modelInference`           | `disabled`                                                  | `bedrock` builds the inference relay and its guardrail (R17, released in 0.11.0). See "Model inference".                                                                                                                                                                                                                                                                                                                                    |
| `bedrockModelId`           | none                                                        | Required with `modelInference=bedrock`, refused without it. One of the allowed on-demand base model ids: `qwen.qwen3-32b-v1:0`.                                                                                                                                                                                                                                                                                                             |
| `allowPlaceholderModel`    | refused                                                     | Passing it fails synth. It does not select a model and it does not mark a deployable template.                                                                                                                                                                                                                                                                                                                                              |
| `chatAssist`               | `false`                                                     | `true` sets `SUAS_CHAT_ASSIST_MODE=enabled` on the API (R18.7, released in SUAS-specs 0.11.0). Needs `modelInference=bedrock`.                                                                                                                                                                                                                                                                                                              |
| `intakeNeededBy`           | `false`                                                     | `true` sets `SUAS_INTAKE_NEEDED_BY_EXTRACTION=enabled` on the API (R22.3, SUAS-specs 0.15.0). Needs `modelInference=bedrock`. Set it only after a recorded Bedrock intake eval meets the R22.3 gate (`docs/runbooks/early-access-operations.md` section 7).                                                                                                                                                                                 |
| `intakeNeededByReader`     | `false`                                                     | `true` sets `SUAS_INTAKE_NEEDED_BY_READER=enabled` on the API (R22.17, SUAS-specs 0.21.0): a reader in code, no model, proposes the needed-by pair and replaces the model's. Needs no `modelInference`. Set it only after the R22.3 gate is met with the reader on.                                                                                                                                                                         |
| `safetyCopyMode`           | `placeholder_test_only`; `approved` with `earlyAccess=true` | `SUAS_SAFETY_COPY_MODE`. Set `approved` to show the D-012 crisis copy. With `earlyAccess=true` it defaults to `approved` and `placeholder_test_only` fails synth (R21.9, SUAS-specs 0.14.0): real users see real crisis copy.                                                                                                                                                                                                               |
| `browserTenantId`          | `00000000-0000-4000-8000-000000000001`                      | `SUAS_BROWSER_TENANT_ID`, the tenant new sign-ups join (same value the retired Worker used)                                                                                                                                                                                                                                                                                                                                                 |
| `availabilityZones`        | first two from `Fn::GetAZs`                                 | Comma list of zones in `region`, if an endpoint service is missing in one                                                                                                                                                                                                                                                                                                                                                                   |
| `webAdapterLayerVersion`   | `30`                                                        | Version of the AWS-published Lambda Web Adapter layer                                                                                                                                                                                                                                                                                                                                                                                       |
| `vaSandbox`                | `false`                                                     | `true` builds the VA verify function and sets `SUAS_VA_CONFIRMATION_MODE=sandbox` on the API. See "VA confirmation". Refused with `earlyAccess=true` (R21.6, SUAS-specs 0.14.0).                                                                                                                                                                                                                                                            |
| `vaProduction`             | `false`                                                     | R21.6 (SUAS-specs 0.14.0). `true` builds the VA verify function against VA production (`VaProductionSecretArn`) and sets `SUAS_VA_CONFIRMATION_MODE=production` on the API. Needs `earlyAccess=true`; refused with `vaSandbox`. See "VA confirmation".                                                                                                                                                                                      |
| `earlyAccess`              | `false`                                                     | R16.1/R16.2, released in SUAS-specs 0.11.0; renamed by R21.2 (SUAS-specs 0.14.0). `true` sets `SUAS_EARLY_ACCESS=enabled` on the API, worker, migrate and relay functions (and `SUAS_ENV=STAGING` on the relay) and throttles the challenge routes `POST /api/v0/auth/challenges` and `POST /app/auth/challenges` (best effort; the app's own limits are the hard bound). It also sets the early-access runtime values: see "Early access". |
| `earlyAccessThrottleRate`  | `2`                                                         | With `earlyAccess=true`: the challenge-route throttle rate (requests per second, positive integer).                                                                                                                                                                                                                                                                                                                                         |
| `earlyAccessThrottleBurst` | `5`                                                         | With `earlyAccess=true`: the challenge-route throttle burst (positive integer).                                                                                                                                                                                                                                                                                                                                                             |
| `region`                   | `us-west-2`                                                 | Region of the Dns, Backend and Web stacks. The WebCert stack stays in `us-east-1`.                                                                                                                                                                                                                                                                                                                                                          |
| `customDomains`            | `true`                                                      | `false`: no Dns or WebCert stack, no certificates, custom domains or DNS records. See "Region-restricted accounts".                                                                                                                                                                                                                                                                                                                         |
| `webOrigin`                | none                                                        | Only with `customDomains=false`. The `WebUrl` origin (`https://<id>.cloudfront.net`), set as `SUAS_CORS_ALLOWED_ORIGINS`.                                                                                                                                                                                                                                                                                                                   |
| `webCertificateArn`        | none                                                        | Only with `customDomains=true`. A `us-east-1` ACM certificate ARN for CloudFront; replaces the WebCert stack.                                                                                                                                                                                                                                                                                                                               |

Hostnames must be inside `rootDomain`, because certificates are validated in the zone this app owns.

The old keys `publicDemo`, `publicDemoThrottleRate` and `publicDemoThrottleBurst` fail synth with a message naming
the new key; there is no alias (R21.2, SUAS-specs 0.14.0).

### Early access (R21.1 to R21.9, SUAS-specs 0.14.0)

With `-c earlyAccess=true` the stack also sets what early-access STAGING needs for real users
(ENVIRONMENT.md §3 rule 6):

- `SUAS_SAFETY_COPY_MODE=approved` (refusing the placeholder) and no VA sandbox (`vaSandbox=true` fails synth).
- `SUAS_SUPPORT_SIGNAL_MODE=disabled` (R21.9(c)), in place of `fixture`.
- `SUAS_TRANSPORTATION_ADAPTER_MODE`, `SUAS_SHELTER_ADAPTER_MODE` and `SUAS_FOOD_ADAPTER_MODE` = `manual`. The
  `fake` adapter reports `PROVIDER_ACCEPTED` for work nobody does (`src/fulfillment/adapters.ts`), so real users get
  manual coordination.
- No fixture registry or mailbox (R21.5): neither `SUAS_STAGING_FIXTURE_*` variable is set and the stack does not
  read `/suas/staging/fixture-registry` or `/suas/staging/fixture-mailbox`, so those SSM parameters may be absent.
  `SUAS_EARLY_ACCESS` opens the relay's recipient allowlist instead. `/suas/staging/email-from` is still required.

Operating rules (R21.15): the VA allowlist changes and their records, the review at each deploy, the compromise
redeploy without `vaProduction`, fingerprint key rotation, display-name lock support and the one-zone Secrets
Manager endpoint are in [`docs/runbooks/early-access-operations.md`](../docs/runbooks/early-access-operations.md).

### Region-restricted accounts and default URLs

Some accounts allow regional services in one region only, and in `us-east-1` allow only ACM, CloudFront, Route 53
and IAM. For those:

- `-c region=<region>` moves the Dns, Backend and Web stacks there (zones, `SUAS_AWS_REGION`, the Web Adapter layer).
- `-c customDomains=false` builds only `Suas-Staging-Backend` and `Suas-Staging-Web`. The web runs on the
  CloudFront domain (`WebUrl` is `https://<id>.cloudfront.net`) and the API on its `execute-api` URL (`ApiUrl`;
  the stage is `$default`, so the URL has no path). The `execute-api` endpoint is enabled only in this mode.
- Without `webOrigin` the API has no CORS allowlist, so the browser cannot call it yet. The CloudFront domain is
  known only after the first deploy, so it takes two builds:
  1. Deploy Backend and Web with `-c region=<region> -c customDomains=false`.
  2. Redeploy the Backend with `-c webOrigin=<WebUrl>` added, then build the web with
     `VITE_SUAS_API_BASE_URL=<ApiUrl>` and redeploy the Web stack.
- Adding the domain later: CloudFront takes certificates from `us-east-1` only. When CloudFormation is not allowed
  there, request the certificate with `aws acm request-certificate --region us-east-1`, validate it, and pass its
  ARN as `-c webCertificateArn=<arn>` with custom domains on. No WebCert stack is then built.

The deploy workflow and `scripts/ci/` still assume `us-west-2` and all four stacks, and `npm run synth:deploy`
does not pass these contexts. That is a CD follow-up; until then use `npm run synth -- -c ...` by hand.

## Stacks

| Stack                  | Region    | Contents                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Suas-Dns`             | us-west-2 | Public hosted zone for `suasqrf.com` (retained on delete), the Resend mail records carried over from Cloudflare, `NameServers` output. No apex or `www` record. No SES identity (suas #305).                                                                                                                                                                                                                                        |
| `Suas-Staging-WebCert` | us-east-1 | DNS-validated ACM certificate for the web hostname (CloudFront needs us-east-1). Passed to the web stack with `crossRegionReferences`.                                                                                                                                                                                                                                                                                              |
| `Suas-Staging-Backend` | us-west-2 | VPC (isolated subnets), VPC endpoints, RDS PostgreSQL 17 (no RDS Proxy, R14.1 proposal), secrets, assets bucket, API / job worker / migrate Lambdas, the email relay Lambda (outside the VPC), the VA verify Lambda (outside the VPC, `vaSandbox` only), the inference relay Lambda and Bedrock guardrail (outside the VPC, `modelInference=bedrock` only), HTTP API with a custom domain, EventBridge Scheduler. No WebSocket API. |
| `Suas-Staging-Web`     | us-west-2 | Private S3 bucket, CloudFront distribution with OAC, `staging.suasqrf.com` A and AAAA alias, `web/dist` upload (only if `web/dist` exists at synth time).                                                                                                                                                                                                                                                                           |

### Email: Resend through a relay (suas #305)

Staging email (sign-in codes and notifications) goes out through Resend's HTTPS API. The VPC has no internet
egress, so the API and job worker never call Resend themselves. They invoke the **email relay** function
(`src/aws/email-relay-lambda.ts`, construct `lib/email-relay.ts`) through the Lambda interface endpoint and hand
it one rendered message with its idempotency key; it sends with the Resend adapter
(`src/notifications/resend-email.ts`, D-004) and answers with that adapter's acknowledgement.

- The relay runs **outside the VPC** with **no database setting** and its own role: it can write its log
  group and read the current (`AWSCURRENT`) version of its one secret, nothing else. The API and job worker roles may invoke the relay and no
  other function.
- The relay reads the Resend API key at run time from the secret named by the `EmailRelaySecretName` output,
  cached per container. The key is not in the template, any Lambda environment or any log. The sender
  (`SUAS_EMAIL_FROM`) comes from the SSM parameter `/suas/staging/email-from`, resolved at deploy and set on the
  relay only; there is no default address.
- Recipients: the API and job worker check the STAGING allowlist before invoking, and the relay checks it again
  before reading the secret. Only synthetic addresses and `+tag` addresses of the fixture mailbox pass.
- Status: a Resend `2xx` with an id is `SENT`; a `4xx` other than `409`/`429` is `UNDELIVERABLE` at once;
  `409`, `429`, `5xx` and timeouts are retried by the job outbox with the same `Idempotency-Key`. A lost invoke
  answer (timeout, dropped connection, relay crash) may follow a send, so it is `UNDELIVERABLE` at once with
  reason `relay_ambiguous_ack` (no blind retry). There are no Resend webhooks yet, so `DELIVERED` and `BOUNCED`
  are not reached.
- Until the secret holds the real key, every send is retried and then settles `UNDELIVERABLE`.

### VA confirmation: the verify function (VA_CONFIRMATION_FLOW W9 item 4)

Off by default: the API runs `SUAS_VA_CONFIRMATION_MODE=disabled` and the confirm route answers
`503 ID_VERIFICATION_UNAVAILABLE`. With `-c vaSandbox=true` the stack adds the **VA verify function**
(`src/aws/va-verify-lambda.ts`, construct `lib/va-verify.ts`; R9.2 option (b)) and sets
`SUAS_VA_CONFIRMATION_MODE=sandbox` and `SUAS_VA_CONFIRMATION_RELAY_FUNCTION` on the API. The API stays in the
isolated subnets, invokes the function through the Lambda interface endpoint with one projection, and gets back
only the normalized result and failure class (`src/identity/va-confirmation-lambda-relay.ts`).

- The function runs **outside the VPC** with **no database setting** and its own role: it can write its log
  group and read the current (`AWSCURRENT`) version of its one secret, nothing else. Only the API role may invoke it; the job worker may not.
- It holds the fixed sandbox base URL (`https://sandbox-api.va.gov/services/veteran-confirmation/v1`, a
  constant, not a setting) and reads the key at run time from the pre-provisioned secret named by the required `VaSandboxSecretArn` parameter
  (`VaVerifySecretArn` output), cached per container for at most five minutes and read again sooner if VA refuses the key. The key
  is not in the template, any Lambda environment or any log. The API holds neither the key nor the base URL.
- It refuses outside `STAGING`. LOCAL `sandbox` has no relay function and calls the VA sandbox directly from
  the API process, which has internet access there; STAGING must use this function because the API's subnets
  have no internet egress (`src/identity/va-confirmation-factory.ts`).
- Before sending anything it checks the vendored projection is the approved one, as the API does when it starts.
  The approval record is part of the deployed code, so revoking it means a redeploy (with the updated record,
  or without `vaSandbox`); every container then runs the new code. It logs only the D035 §13 telemetry (status,
  failure class, latency bucket), never a projection value or a VA response body.
- Its own egress is not host-filtered: the control is what it holds, not the network path (W9 item 4).
- A missing, unreadable or malformed key fails closed: every confirm answers `UNAVAILABLE` / `CONFIGURATION_INVALID`, which
  never counts toward the attempt limits. Self-attestation stays available. Each such refusal is logged as
  `va_verify_refused` / `not_configured`, and the `VaVerifyNotConfigured` alarm fires on one in 5 minutes (see
  "Alarms"). Nothing fires before someone tries to confirm, so the deploy step below still checks the key.
- Synthetic VA test identities only.

#### VA production on early-access STAGING (R21.6, SUAS-specs 0.14.0)

`-c vaProduction=true` (with `earlyAccess=true`, never with `vaSandbox`) builds the same function with
`SUAS_VA_CONFIRMATION_TARGET=production`: it calls `https://api.va.gov/services/veteran-confirmation/v1` with the
same request and `apikey` header, and reads the key from the separate secret named by the required
`VaProductionSecretArn` parameter (`suas/staging/va-production-XXXXXX`, JSON property
`SUAS_VA_CONFIRMATION_PRODUCTION_API_KEY`; a sandbox secret cannot serve it). The API gets
`SUAS_VA_CONFIRMATION_MODE=production` and `SUAS_VA_CONFIRMATION_BASE_URL` set to that URL, never the key.

- The API asks for the environment it records (`provider_environment` in the invoke) and the function refuses
  any other one; an answer without the matching label is `UNAVAILABLE` / `CONFIGURATION_INVALID`.
- The API and the function refuse until the vendored projection approval names `PRODUCTION` in
  `approved_targets`. The released record names no target, which means sandbox only, so a production deploy
  refuses to start until a production approval record (D035 §7 Privacy/Security evidence) is vendored.
- Until a possession factor exists, production serves only the accounts listed in the SSM String parameter
  `/suas/staging/va-production-allowlist` (`tenant-id:user-id` pairs, comma separated, at most 50), which the stack
  passes to the API as `SUAS_VA_PRODUCTION_ALLOWLIST`. Create it before a `vaProduction` deploy; the API refuses to
  start without it. Changes, their records and the compromise response: the early-access operations runbook.
- Limits on the API: `SUAS_VA_CONFIRMATION_ACCOUNT_DAILY_CAP` (default 5 per account per rolling 24 hours, any status),
  at most 2 distinct identities per account ever (shared with earlier accounts of the same email), and
  `SUAS_VA_CONFIRMATION_DAILY_CAP` (default 200 per tenant). The API logs the warnings `va_production_tenant_cap_near`
  (80%) and `va_production_tenant_cap_reached` (tenant id only); no alarm is wired to them yet.
- Keep it off until VA approves production access and the evidence is accepted (R21.6). Provision the production
  secret like the sandbox one (manual step 7) and pass `--parameters Suas-Staging-Backend:VaProductionSecretArn=<ARN>`.

### Model inference (R17, released in 0.11.0)

R17.1 to R17.7 are released in SUAS-specs 0.11.0 (D-064) for synthetic STAGING only; PRODUCTION refuses inference. Off
by default: the API runs `SUAS_MODEL_INFERENCE_MODE=disabled` and the template has no Bedrock resource or grant.
With `-c modelInference=bedrock -c bedrockModelId=qwen.qwen3-32b-v1:0` (Qwen3 32B) the stack adds:

- **The inference relay** (`src/aws/inference-relay-lambda.ts`, construct `lib/inference-relay.ts`): outside the
  VPC, Node 22 arm64, 512 MB, no database setting, no secret. Its settings are `SUAS_ENV`, `SUAS_AWS_REGION`,
  `SUAS_BEDROCK_MODEL_ID` and the guardrail id and version. Its timeout is 27 s: above the longest Bedrock call it
  makes (extraction, at most 24 s with retries), below the API's 28 s invoke abort
  (`src/inference/lambda-relay-inference.ts`), the 29 s HTTP API limit and the API's 30 s. No reserved
  concurrency, like the other relays: it holds no database connection, and the API's 15 caps its callers.
- **A Bedrock guardrail** (`suas-staging-inference`) and one numbered version of it: HATE, INSULTS, SEXUAL,
  VIOLENCE and MISCONDUCT at MEDIUM on input and output, PROMPT_ATTACK at HIGH on input only. There is no PII
  policy. A blocked message or answer reads "This message can't be processed. Please use the request form." The
  version's description carries a hash of the configuration, so a changed configuration makes a new version.
  The version has one logical id and the default `Delete` policy, so a new version replaces the old one, and
  CloudFormation deletes the old one in the update's cleanup: versions do not pile up.
- **Alarms** (sent to `Suas-Staging-Alarms`, like the others; see "Alarms"): on the relay's own log lines, `InferenceRelayFailures`
  when the relay's settings are malformed (`not_configured`) or a model call is unavailable or times out, and
  `InferenceRelayRefusals` when the guardrail or a content filter refuses a turn. A malformed event or an invalid
  model answer is refused by design and does not count. On the API's log lines, `InferenceRelayInvokeFailures`
  when a turn through the relay is unavailable or times out: a throttle, missing grant, relay crash or timeout, or
  API abort, which only the API logs. A refused or invalid turn is left to the relay's alarms.
- **IAM:** the relay role may `bedrock:InvokeModel` on the one foundation model in the stack's region only
  (`arn:<partition>:bedrock:<region>::foundation-model/<bedrockModelId>`). The model is invoked on demand there:
  no inference profile and no cross-region routing. Synth accepts only the exact ids in
  `ALLOWED_BEDROCK_MODEL_IDS` (`infra/lib/config.ts`, today `qwen.qwen3-32b-v1:0`), so a profile id, another
  model or a case variant is refused. There is no `bedrock:InferenceProfileArn` condition: it applies only to
  profile-routed calls, and the grant already names the one foundation-model ARN. It may also `bedrock:ApplyGuardrail` on the one guardrail. No
  other role has a Bedrock action. The API role gets `lambda:InvokeFunction` on the relay only.
- **API settings:** `SUAS_MODEL_INFERENCE_MODE=bedrock`, `SUAS_BEDROCK_MODEL_ID`, `SUAS_BEDROCK_GUARDRAIL_ID`,
  `SUAS_BEDROCK_GUARDRAIL_VERSION` and `SUAS_MODEL_INFERENCE_RELAY_FUNCTION`. The API refuses to start in STAGING
  with `bedrock` and no relay. The job worker and migrate function never call a model.
- **Chat assist** (R18.7, released in SUAS-specs 0.11.0): `-c chatAssist=true`, refused without
  `modelInference=bedrock`, adds `SUAS_CHAT_ASSIST_MODE=enabled` to the API only. It reuses the relay, model and
  guardrail with purpose `chat_assist`, which the relay checks itself, so there is no IAM change. The relay shares
  the API's code asset, so one deploy of the commit updates both. Off, the variable is unset and the API reads
  `disabled`.
- **Needed-by extraction** (R22.3, SUAS-specs 0.15.0): `-c intakeNeededBy=true`, refused without
  `modelInference=bedrock`, adds `SUAS_INTAKE_NEEDED_BY_EXTRACTION=enabled` to the API only. The Intake Assistant
  then offers the model the two needed-by arguments on its existing tool, through the same relay and purpose, so
  there is no IAM change. Off, the variable is unset, the API reads `disabled`, and people pick the date by hand.

Cost: there is no `bedrock-runtime` VPC endpoint (an interface endpoint is about $7.30/mo per zone, see "Cost"). The
API reaches the relay over the existing Lambda endpoint, and the relay, outside the VPC, calls Bedrock's public
endpoint. The added fixed cost is nothing; Bedrock bills per token and the relay per invocation. Model invocation
logging stays off. No Anthropic first-use form applies. The operator makes the first invocation, in the console or
CLI, never this template: some Bedrock models create an AWS Marketplace subscription on first call, so that step
creates it if applicable. The relay role has no Marketplace permission, so it cannot do that itself.

### Network

- 2 AZs, isolated subnets only. **No NAT gateway, no internet gateway, no route off the VPC.**
- S3 gateway endpoint, plus one interface endpoint (private DNS on) for each AWS service the code calls.
- The Lambda interface endpoint is in **one zone** only, the first isolated subnet (R14.1 proposal, lean synthetic
  STAGING). Private DNS resolves `lambda.us-west-2.amazonaws.com` to that endpoint's address from every subnet, and
  the VPC's local route carries traffic between zones, so the API and job worker reach it from either zone. If that
  zone fails, email relay invokes fail until it recovers. The sender treats a lost connection as ambiguous
  (`src/notifications/lambda-relay-sender.ts`), so those sends settle `UNDELIVERABLE` (`relay_ambiguous_ack`), not
  retried.
- The Secrets Manager interface endpoint follows the same one-zone rule (R21.9). If that zone fails, a cold start
  cannot read its secrets and the function fails closed until it recovers; warm containers keep theirs. Its
  endpoint policy allows one thing: `secretsmanager:GetSecretValue` on the five secrets the in-VPC functions read
  (session, fingerprint key, reader token, admin and `suas_app` database logins), with `aws:PrincipalAccount` and
  `aws:ResourceAccount` equal to this account and `aws:PrincipalArn` one of the API, job worker and migrate roles.
  So code in the VPC cannot use it for other secrets, other calls or another account.
- The S3 gateway and Lambda interface endpoints carry the same kind of policy (Round 23 S5), for the two in-VPC
  callers of S3 and Lambda, the API and job worker roles, with `aws:PrincipalAccount` and `aws:ResourceAccount`
  equal to this account. S3: `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on the assets bucket's objects
  and `s3:ListBucket` on the bucket (so a missing key stays a 404). Lambda: `lambda:InvokeFunction` on the
  email relay and, when built, the VA verify function and the inference relay. So data cannot leave through
  another bucket or function. Nothing else uses these endpoints: Lambda fetches its code and the Web Adapter
  layer itself, CloudFormation and CDK asset uploads run outside the VPC, the database has no S3 integration,
  and the migrate group has no route to S3.
- Security groups: the Lambda group (API, job worker) and the migrate group to RDS on 5432, nothing else into the
  database group. Lambda egress is otherwise HTTPS only, and only the endpoint security group accepts it. The
  migrate group's only other egress is HTTPS to the endpoint group, to read its secrets. The database is not public.
- The licence reader (suas-specs R10.1, proposal) would need the job worker to reach the reader's host, which is
  outside AWS. That egress waits on the owner's R9.2 decision (question 8) and is not built here: no NAT, no
  `SUAS_SCRY_BASE_URL`, and `SUAS_LICENCE_READER_MODE=disabled` on every function. Before staging turns the reader
  on, the largest payload the tunnel accepts must be measured (SCRY_LICENCE_FALLBACK.md L9.5), and
  `SUAS_LICENCE_SYNTHETIC_IIN` must be set on both the API and the job worker (they share one config schema).

### AWS services the staging template calls, and the endpoints they need

The API Gateway push adapter (`src/realtime/apigw-connection-push.ts`) stays in the repository; this template
does not select it and creates no `execute-api` endpoint (R6.12 is not accepted). The Bedrock adapter
(`src/inference/bedrock-inference.ts`) runs only in the inference relay, outside the VPC, so there is no
`bedrock-runtime` endpoint either (R17.3, released in 0.11.0).

| Service             | SDK client                        | Code that uses it                                                                       | Endpoint                   |
| ------------------- | --------------------------------- | --------------------------------------------------------------------------------------- | -------------------------- |
| AWS Lambda (Invoke) | `@aws-sdk/client-lambda`          | `src/notifications/lambda-relay-sender.ts` (`InvokeCommand`, the email relay)           | interface `lambda`         |
| AWS Lambda (Invoke) | `@aws-sdk/client-lambda`          | `src/identity/va-confirmation-lambda-relay.ts` (the VA verify function, vaSandbox only) | interface `lambda`         |
| AWS Lambda (Invoke) | `@aws-sdk/client-lambda`          | `src/inference/lambda-relay-inference.ts` (the inference relay, modelInference=bedrock) | interface `lambda`         |
| Amazon S3           | `@aws-sdk/client-s3`              | `src/storage/s3-object-storage.ts` (put, get, delete)                                   | gateway `s3`               |
| AWS Secrets Manager | `@aws-sdk/client-secrets-manager` | `src/aws/runtime-secrets.ts` (`GetSecretValue` at cold start, R21.9)                    | interface `secretsmanager` |

Not needed: **CloudWatch Logs** (the code never calls it; Lambda logging does not use the VPC), **STS/KMS**
(credentials come from the Lambda role).

### Assets bucket

Licence review images live under `licence-reviews/<review_id>/` in this bucket (SCRY_LICENCE_FALLBACK.md §2.3).
The prefix may keep no copies, and a prefix cannot opt out of bucket-wide versioning or a backup plan. So the
bucket has no versioning and no replication, and no AWS Backup plan exists in these stacks. Tests fail if
any of these appear; adding one would need a dedicated licence bucket first. A lifecycle rule
(`LicenceReviewsBackstop`) expires objects under the prefix after 30 days (the owner-set D-007 exception) and
aborts unfinished multipart uploads after 1 day. It is a backstop: the application deletes the images at the
decision.

### Database

PostgreSQL 17, `db.t4g.micro`, single-AZ, 20 GB gp3, encrypted, 7-day backups, deletion protection, final
snapshot on delete. `rds.force_ssl=1`. Credentials are generated into Secrets Manager (URL-safe
characters): the admin login `suas_admin` and the app login `suas_app` (R21.9(b)).

The API and job worker connect as **`suas_app`**; the migrate function keeps `suas_admin`. After applying
migrations, every migrate run ensures the role (`src/db/app-role.ts`): it creates it or resets its password and
attributes (`LOGIN NOCREATEDB NOCREATEROLE`), then grants `CONNECT` on the database, `USAGE` on schema `public`,
`SELECT, INSERT, UPDATE, DELETE` on every table, `USAGE, SELECT` on every sequence, and the same through
`ALTER DEFAULT PRIVILEGES` for tables and sequences later migrations add. It revokes everything else on tables and
sequences, `CREATE` on `public`, and `INSERT, UPDATE, DELETE, TRUNCATE` on the migration bookkeeping
(`suas_schema_migrations`, `suas_schema_metadata`), which startup only reads. So the role runs no DDL, `TRUNCATE`,
`REFERENCES` or `TRIGGER`. The password reaches PostgreSQL only as a SCRAM-SHA-256 verifier computed in Node and
bound as a transaction-local setting; a failure reports its SQLSTATE only. Functions need no grant: every function
in the schema is a trigger function, executable by `PUBLIC` by default. Advisory locks need no grant either.

There is **no RDS Proxy** (R14.1 proposal, lean synthetic STAGING). The API, job worker and migrate functions all
connect to the instance endpoint directly, with `DATABASE_SSL_MODE=verify` (the certificate chain and the host name,
as libpq's `verify-full`; `src/db/pool.ts`) and the RDS CA bundle, shipped as
`assets/rds-global-bundle.crt` (public certificates, from `truststore.pki.rds.amazonaws.com`) and set as
`DATABASE_SSL_CA_FILE`. The migrate function would need a direct connection anyway (the migrator holds a session
advisory lock; plan §4.1). Each warm API or job-worker container holds up to `DATABASE_POOL_MAX=3` connections
(migrate holds 1), and without a proxy nothing pools them across containers. The account's Lambda concurrency
limit (1000) does not bound them, so reserved concurrency does (R14.1, SUAS-specs #100): **15 on the API, 2 on
the job worker and 1 on migrate**. Nominal active-pool budget: 15 × 3 + 2 × 3 + 1 × 1 (migrate) = **52 connections**.
This is not a hard ceiling: frozen containers, replaced versions and administrative sessions can
retain connections. Reserved PostgreSQL slots reduce the usable part of `max_connections=80`.
Qualify live session counts during an approved synthetic load and recycle test before operation. The parameter
group pins `max_connections` at **80**, below the `db.t4g.micro` default (LEAST({DBInstanceClassMemory/9531392}, 5000), at
most 112 for 1024 MiB), so the budget is checked against the limit the instance has; 3 of those are reserved for superusers. It is a static
parameter: changing it needs a reboot. Tests keep the budget at 60 or less and below `max_connections` less 3, and an
alarm fires at 70 connections (see "Alarms"). Lambda throttles a 16th concurrent API request instead of letting it fail
on a database connection. Under the deploy workflow (`-c deploymentPipeline=true`, `lib/deployment-mode.ts`) the
API and job worker are set to 0 while a mode blocks them and back to 15 and 2 once it does not; migrate keeps 1.
See "Known risks".

### Cost

Rough monthly estimates in `us-west-2` from the R14.1 proposal, not checked against an AWS bill: about **$55/mo as
first designed** versus about **$26/mo lean**. The difference is RDS Proxy (about $22/mo, billed at its 2-vCPU
minimum) and the Lambda interface endpoint's second zone (about $7.30/mo per zone). See "Before production".
The Secrets Manager interface endpoint (R21.9) adds about $7.30/mo (one zone), plus Secrets Manager's per-call
charge for one read per secret per cold start. The seven service-metric alarms (Round 23 S6) add about $0.70/mo
(standard-resolution alarms, about $0.10 each).

### Lambda package

`lib/lambda-code.ts` builds one directory used by the four functions (API, job worker, migrate, email relay). esbuild still bundles
`src/aws/websocket-lambda.ts` with the other entries so the push handler keeps compiling, and the
directory also carries `package.json`,
`migrations/`, `run.sh` and the RDS CA bundle. These are the on-disk files the code resolves beside the
bundle (`src/provenance/build-info.ts`, `src/db/migration-files.ts`). The AWS SDK is bundled, not taken from
the runtime. Provenance (`SUAS_BUILD_COMMIT`, `SUAS_BUILD_TIMESTAMP`) is stamped from git at synth time
(the commit date, so the template is stable per commit), or from `-c buildCommit=` / `-c buildTimestamp=`.

| Function   | Handler                | Network SG | Notes                                                                                                        |
| ---------- | ---------------------- | ---------- | ------------------------------------------------------------------------------------------------------------ |
| API        | `run.sh` (Web Adapter) | Lambda     | Node 22, arm64, 512 MB, 30 s, behind the HTTP API. `SUAS_MIGRATIONS_MODE=validate`. Reserved concurrency 15. |
| Job worker | `job-worker.handler`   | Lambda     | One pass (`job-worker --once`): widening sweep, then one batch of due outbox jobs. Reserved concurrency 2.   |
| Migrate    | `migrate.handler`      | Migrate    | `migrate apply`, direct to RDS. Invoked by hand. No custom resource. Reserved concurrency 1.                 |

EventBridge Scheduler invokes the job worker every minute (the Scheduler minimum for a rate). Overlapping runs are
safe because jobs are claimed with leases. The two handlers `src/aws/job-worker-lambda.ts` and
`src/aws/migrate-lambda.ts` (and the shared loop in `src/jobs/worker.ts`) were added for this app; they throw on
failure so the invocation fails.

### Secrets

R21.9(a) (SUAS-specs 0.14.0): **no Lambda environment holds a secret value or a CloudFormation dynamic reference.**
Each in-VPC function's environment holds only secret ARNs (`*_SECRET_ID`), and `src/aws/runtime-secrets.ts` reads
the values from Secrets Manager once per container, before configuration loads. A secret that cannot be read, is
empty or is malformed stops startup with an error naming the id variable, never the value. LOCAL and TEST set no
`*_SECRET_ID` and keep plain variables.

| Variable                         | Secret                                                             | Fills                                        | Functions                |
| -------------------------------- | ------------------------------------------------------------------ | -------------------------------------------- | ------------------------ |
| `SUAS_SESSION_SECRET_ID`         | `SessionSecret` (64 generated characters)                          | `SUAS_SESSION_SECRET`                        | API, job worker, migrate |
| `SUAS_FINGERPRINT_KEY_SECRET_ID` | `FingerprintKeySecret` (64 letters and digits, base64 of 48 bytes) | `SUAS_FINGERPRINT_KEY`                       | API, job worker          |
| `SUAS_SCRY_API_TOKEN_SECRET_ID`  | `ScryApiTokenSecret` (64 generated characters)                     | `SUAS_SCRY_API_TOKEN`                        | job worker               |
| `SUAS_DATABASE_SECRET_ID`        | `AppDatabaseSecret` (`suas_app`); the admin secret on migrate      | the login on `DATABASE_URL`                  | API, job worker, migrate |
| `SUAS_APP_DATABASE_SECRET_ID`    | `AppDatabaseSecret`                                                | the `suas_app` password the migrate run sets | migrate                  |

`DATABASE_URL` in the environment names the instance and database only (`postgresql://<instance address>:5432/suas`);
the loader adds the secret's login. Each role has `secretsmanager:GetSecretValue` on exactly the secrets in its
row, nothing else (see "IAM"). `SUAS_FINGERPRINT_KEY_ID=staging-1` stays a plain value. Rotating the fingerprint key
(at least every 24 months, R21.15 (b)) needs the previous key beside the new one, and the loader has no secret for
`SUAS_FINGERPRINT_KEY_PREVIOUS` yet; a plain variable would put a key in the environment. See the schedule in
[`docs/runbooks/early-access-operations.md`](../docs/runbooks/early-access-operations.md). The reader token's value is also set on the reader.

Rotating a secret: put the new value, then start new containers (a deploy, or a configuration change); warm
containers keep the old value. For `AppDatabaseSecret`, run the migrate function first so the role takes the new
password. The bootstrap boundary (`SuasStagingRuntimeBoundary`) allows these reads in its own statement,
`RuntimeSecretsInVpc`: `GetSecretValue` only, on these five generated secrets by name, and `GeneratedSecrets` lists
`AppDatabaseSecret`. Update the bootstrap stack from the administrator identity before the first deploy that needs
it; until then CloudFormation cannot create the app secret and the functions fail closed at startup
([`docs/runbooks/aws-staging-bootstrap.md`](../docs/runbooks/aws-staging-bootstrap.md)).

### Environment variables (API function)

All values are plain; secrets appear only as ARNs (see "Secrets"). Other functions get the subset they need (see `lib/backend-stack.ts`);
each function's environment is checked against the application's own config validator in the tests.

| Variable                                                                                        | Value                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SUAS_ENV`                                                                                      | `STAGING`                                                                                                                                                                                                                                            |
| `SUAS_SPEC_VERSION`, `SUAS_RELEASE_MANIFEST`                                                    | from `src/release/pins.ts` (so a re-pin follows automatically)                                                                                                                                                                                       |
| `SUAS_ALLOW_REAL_EXTERNAL_EFFECTS`                                                              | `false`                                                                                                                                                                                                                                              |
| `SUAS_SESSION_SECRET_ID`                                                                        | ARN of the session secret, read at startup (see "Secrets")                                                                                                                                                                                           |
| `SUAS_FINGERPRINT_KEY_SECRET_ID`, `SUAS_FINGERPRINT_KEY_ID`                                     | ARN of the fingerprint key secret, `staging-1`; API and job worker only                                                                                                                                                                              |
| `DATABASE_URL`, `SUAS_DATABASE_SECRET_ID`                                                       | `postgresql://<instance address>:5432/suas` with no login, and the ARN of the `suas_app` secret whose login the loader adds (no RDS Proxy, R14.1 proposal). The migrate function names the admin secret and also gets `SUAS_APP_DATABASE_SECRET_ID`. |
| `DATABASE_SSL_MODE`, `DATABASE_SSL_CA_FILE`, `DATABASE_POOL_MAX`                                | `verify`, `/var/task/rds-global-bundle.crt`, `3` on the API and job worker; the migrate function sets `DATABASE_POOL_MAX` to `1`                                                                                                                     |
| `SUAS_MIGRATIONS_MODE`                                                                          | `validate` (the migrate function uses `apply`; the job worker uses `off`)                                                                                                                                                                            |
| `SUAS_BROWSER_AUTH_MODE`, `SUAS_BROWSER_TENANT_ID`                                              | `email_otp`, the `browserTenantId` context                                                                                                                                                                                                           |
| `SUAS_EMAIL_MODE`, `SUAS_EMAIL_RELAY_FUNCTION`                                                  | `resend`, the relay function name (API and job worker). `RESEND_API_KEY` and `SUAS_EMAIL_FROM` are set on the relay only.                                                                                                                            |
| `SUAS_VA_CONFIRMATION_MODE`, `SUAS_VA_CONFIRMATION_RELAY_FUNCTION`                              | unset (`disabled`); with `vaSandbox=true`, `sandbox` and the verify function name (API only); with `vaProduction=true`, `production`, the function name and the production base URL. Never a VA key on the API.                                      |
| `SUAS_SMS_MODE`                                                                                 | `sink` (as today's staging)                                                                                                                                                                                                                          |
| `SUAS_AWS_REGION`                                                                               | the `region` context (default `us-west-2`)                                                                                                                                                                                                           |
| `SUAS_MODEL_INFERENCE_MODE`                                                                     | the `modelInference` context (default `disabled`). See "Model inference".                                                                                                                                                                            |
| `SUAS_BEDROCK_MODEL_ID`, `SUAS_BEDROCK_GUARDRAIL_ID`, `SUAS_BEDROCK_GUARDRAIL_VERSION`          | unset; with `modelInference=bedrock`, the `bedrockModelId` context and the guardrail's id and version (API and relay).                                                                                                                               |
| `SUAS_MODEL_INFERENCE_RELAY_FUNCTION`                                                           | unset; with `modelInference=bedrock`, the inference relay function name (API only).                                                                                                                                                                  |
| `SUAS_CHAT_ASSIST_MODE`                                                                         | unset (`disabled`); with `chatAssist=true`, `enabled` (API only). See "Model inference".                                                                                                                                                             |
| `SUAS_INTAKE_NEEDED_BY_EXTRACTION`                                                              | unset (`disabled`); with `intakeNeededBy=true`, `enabled` (API only). See "Model inference".                                                                                                                                                         |
| `SUAS_INTAKE_NEEDED_BY_READER`                                                                  | unset (`disabled`); with `intakeNeededByReader=true`, `enabled` (API only). No model.                                                                                                                                                                |
| `SUAS_OBJECT_STORAGE_MODE`, `SUAS_S3_BUCKET`                                                    | `s3`, the assets bucket (API and job worker)                                                                                                                                                                                                         |
| `SUAS_ID_VERIFICATION_MODE`                                                                     | `disabled` (no provider chosen). `fake` is refused on STAGING (D-052).                                                                                                                                                                               |
| `SUAS_LICENCE_READER_MODE`                                                                      | `disabled` on every function (R10.1 proposal; reader egress undecided, R9.2). `SUAS_SCRY_BASE_URL` is not set.                                                                                                                                       |
| `SUAS_CHAT_PUSH_MODE`                                                                           | `disabled`. R6.12 is not accepted. `SUAS_CHAT_WS_ENDPOINT` and `SUAS_CHAT_WS_PUBLIC_URL` are not set.                                                                                                                                                |
| `SUAS_CORS_ALLOWED_ORIGINS`                                                                     | `https://<webHostname>` (`https://staging.suasqrf.com`), API function only (R11.3, D-038). See "Cross-origin web client".                                                                                                                            |
| `SUAS_STAGING_FIXTURE_REGISTRY`                                                                 | the SSM parameter `/suas/staging/fixture-registry`, resolved at deploy; also on the job worker and migrate functions (R11.5, D-052). Not set with `earlyAccess=true` (R21.5).                                                                        |
| `SUAS_STAGING_FIXTURE_MAILBOX`                                                                  | the SSM parameter `/suas/staging/fixture-mailbox` (one real mailbox), resolved at deploy; same three functions and the relay (R11.7). Not set with `earlyAccess=true` (R21.5).                                                                       |
| `SUAS_TRANSPORTATION_ADAPTER_MODE`, `SUAS_SHELTER_ADAPTER_MODE`, `SUAS_FOOD_ADAPTER_MODE`       | `fake`; `manual` with `earlyAccess=true` (ruling R5)                                                                                                                                                                                                 |
| `SUAS_PEER_SUPPORT_ADAPTER_MODE`                                                                | `manual`                                                                                                                                                                                                                                             |
| `SUAS_SUPPORT_SIGNAL_MODE`, `SUAS_SAFETY_COPY_MODE`, `SUAS_SENSITIVE_AGGREGATE_REPORTING`       | `fixture` (`disabled` with `earlyAccess=true`, R21.9(c)), the `safetyCopyMode` context, `disabled`                                                                                                                                                   |
| `SUAS_HTTP_HOST`, `SUAS_HTTP_PORT`                                                              | `0.0.0.0`, `8080`                                                                                                                                                                                                                                    |
| `SUAS_LOG_LEVEL`                                                                                | `info`                                                                                                                                                                                                                                               |
| `SUAS_BUILD_COMMIT`, `SUAS_BUILD_TIMESTAMP`                                                     | stamped at synth                                                                                                                                                                                                                                     |
| `AWS_LAMBDA_EXEC_WRAPPER`, `AWS_LWA_PORT`, `AWS_LWA_READINESS_CHECK_PATH`, `AWS_LWA_ASYNC_INIT` | `/opt/bootstrap`, `8080`, `/api/v0/health`, `true` (Lambda Web Adapter)                                                                                                                                                                              |

`SUAS_DEMO_FIXED_CODE` is not set. `RESEND_API_KEY` is not used.

### Cross-origin web client (R11.3)

The web app on `staging.suasqrf.com` calls `api.staging.suasqrf.com` with Bearer, a different origin, so the API
lists the web origin in `SUAS_CORS_ALLOWED_ORIGINS` (contributor proposal R11.3, specs #75, not released; D-038
parsing rules are released in 0.7.0). Consequence (AUTH.md §9.3): with a non-empty allowlist the legacy `/app`
session cookie is `SameSite=None; Secure` instead of `Strict`, and the allowlisted origin has credentialed access to
the `/app` session. The web client does not use that cookie (it sends Bearer, and `/api/v0` never reads cookies), so
the trust boundary is the staging web origin only. Changing `webHostname` changes the listed origin with it.

### Fixture registry and seed (R11.5)

STAGING admits only the `tenant-id:user-id` pairs in `SUAS_STAGING_FIXTURE_REGISTRY` (D-052); an empty registry
admits nobody. The stack reads the registry from the SSM String parameter `/suas/staging/fixture-registry`.
CloudFormation resolves it at each deploy, so no function reads SSM at run time and none has an `ssm:` grant;
change the value, then redeploy `Suas-Staging-Backend`. The parameter must exist before the first deploy without
`earlyAccess`; with `earlyAccess=true` the stack reads neither fixture parameter (R21.5). The registry holds
identifiers only.

Sign-in on STAGING is an emailed code, which a synthetic address never receives. So a fixture address may also be
a plus address `local+tag@domain` of the one mailbox in `/suas/staging/fixture-mailbox` (R11.7, contributor
proposal, specs #75, not released): a mailbox that supports plus addressing delivers `<local>+vet1@<domain>` to `<local>@<domain>`, so every
fixture's code arrives in that inbox. The bare mailbox is never a fixture address. The mailbox is the one real
address in this setup: it lives only in SSM and, after deploy, in the Lambda configuration; never in code or the
template. Steps:
[docs/runbooks/aws-staging-fixtures.md](../docs/runbooks/aws-staging-fixtures.md).

### IAM

Each function has its own role with no managed policies: write to its own log group, plus the ENI actions Lambda
needs in a VPC (not scopable). Added grants: `secretsmanager:GetSecretValue` on exactly the secrets the
function's environment names (R21.9; see "Secrets"); `lambda:InvokeFunction` on the email relay only (API and job worker);
S3 get/put/delete on the assets bucket objects plus `s3:ListBucket` on the bucket itself (API; without it a
missing key returns AccessDenied instead of NoSuchKey). This covers the licence images too: submit, the admin image
route and deletion. The job worker gets S3 get/delete on `licence-reviews/*` only, plus `s3:ListBucket` on the
bucket with no condition, so a missing image reads as 404 (`PHOTOS_GONE`), not 403 (SCRY_LICENCE_FALLBACK.md
L4.7). AWS documents the 404 only for an unconditioned grant; listing shows key names, which are opaque ids. There is no
`execute-api:ManageConnections` grant, and no Bedrock grant unless `modelInference=bedrock` (then on the inference
relay role only; see "Model inference"). The ENI actions are the six in `AWSLambdaVPCAccessExecutionRole`,
including `ec2:DescribeSubnets`. The email relay is not in the VPC: its role has no ENI actions, only its log
group and `secretsmanager:GetSecretValue`/`DescribeSecret` on its own secret. With `vaSandbox=true` the API also
gets `lambda:InvokeFunction` on the VA verify function only, and that function's role has the same shape as the
email relay's: its log group and its own secret.

### Logs

CloudWatch log groups for every function and the HTTP API access log, retained 30 days. The API access log is a
fixed metadata record (request id, route key, status, latency): no bodies, paths, query strings or addresses.
The API (Fastify/pino) logs
method, path and status per request, never bodies: no code in `src/intake`, `src/catalog`, `src/inference` or
`src/http` logs request bodies or intake text, and `src/inference/bedrock-inference.ts` logs only the outcome.

### Alarms

Each of the API and job-worker log groups has a metric filter for the messages the code logs on failure:
`job_failed` and `sweep_failed` (`src/jobs/worker.ts`) and `chat push failed` (`src/chat/send.ts`). An alarm per
group fires on one or more in 5 minutes. A second filter and alarm on each of those groups count the email relay
failures, `relay_ambiguous_ack` (the invoke's answer was lost) and `relay_unavailable` (Lambda refused the invoke),
from the `email_send` outcome line (`src/notifications/channels.ts`); losing the one Lambda endpoint zone shows here.
They match terms, because the Node runtime prefixes the job worker's lines. An alarm on the instance's
`DatabaseConnections` (maximum over 5 minutes) fires at 70, between the budget of 52 and `max_connections` 80.
Service-metric alarms (Round 23 S6, `lib/alarms.ts`): the HTTP API's `5xx` (`AWS/ApiGateway`, dimensions `ApiId`
and `Stage` `$default`) on one in 5 minutes; Lambda `Errors` (3 or more in 5 minutes) and `Throttles` (one or
more) for the API and the job worker; the database's `FreeStorageSpace` under 2 GiB and `CPUUtilization` above
80% for three 5-minute periods (15 minutes). A 4xx alarm is left out: sign-in, session expiry and not-found
answers are 4xx by design. Under the deploy workflow, the API throttles while maintenance sets it to 0, so the
throttle alarm fires during that window and recovers after it.
With `vaSandbox=true`, the VA verify function's log group also counts `va_verify_refused` lines with reason
`not_configured` (no valid key in its secret, or the secret could not be read) and alarms on one in 5 minutes.
Every alarm sends ALARM and OK transitions to `Suas-Staging-Alarms`. Its email subscription uses
the required NoEcho `AlarmEmail` parameter. Confirm the subscription and receive a test notification
before accepting STAGING. No alarm payload includes a VA projection, provider body or key. The inline
job dispatcher in the API logs a different message (`[suas] job <type> failed`, `src/app.ts`) that these filters
do not match.

### Log retention of CDK-owned helper functions

Application function log groups use 30-day retention (`RetentionDays.ONE_MONTH`). The site upload sets that
same retention on its own log group, and only when `web/dist/index.html` exists at synth so the upload is created.
CDK-owned helper functions that do not take a log group in this code (the cross-region export reader/writer, the
VPC default-security-group restrictor, and the S3 auto-delete helper) are left on the AWS default, which does not
expire those logs. The alarm topic is created by the backend. No Content-Security-Policy is added by this app.

### Web

Private bucket (block public access, SSL enforced), CloudFront with Origin Access Control, redirect to HTTPS, TLS
1.2 minimum, AWS managed security-headers policy, 403/404 answered with `/index.html`. A Content-Security-Policy is
not set yet. **Build the SPA for staging before deploying the web stack:**
`cd web && VITE_SUAS_API_BASE_URL=https://api.staging.suasqrf.com npm run build`. The `web/dist` that
`web npm run check` produces has no API URL and is wrong for deployment. With the backend deployed with
`-c earlyAccess=true`, also set `VITE_SUAS_EARLY_ACCESS=enabled` so the build is noindex with a `robots.txt` of
`Disallow: /`; that is all the flag does (R21.2, SUAS-specs 0.14.0). The build fails if the retired
`VITE_SUAS_PUBLIC_DEMO` is set. The web app shows no sign-in acknowledgement (R21.3) and no environment chip (R21.2).

## Deploy order (not done yet)

Do not deploy until the AWS account layout is decided. When it is, from `infra/` with credentials for the chosen
account (`export CDK_DEFAULT_ACCOUNT=<account id>`; never commit it). Do not pass `modelInference=bedrock` until
the owner releases R17 and gives the written OK:

1. Provision all three execution policies and the runtime boundary from the bootstrap runbook,
   then `cdk bootstrap` the account for `us-west-2` **and** `us-east-1` (cross-region references and the certificate need both).
2. Export the Cloudflare zone (manual step 1), then `cdk deploy Suas-Dns`. Note the `NameServers` output. That note is prep only.
3. **Do not change the registrar name servers.** The nameserver cutover waits for the suas-specs #61 R6.8 gate and an
   owner decision (manual step 1). Until both are recorded, leave the registrar pointing at Cloudflare. Certificates
   and DKIM stay pending while the domain still resolves from Cloudflare. Keep the zone export and the `NameServers`
   output for that later decision. Do not apply them.
4. Pass the required private `Suas-Staging-Backend:AlarmEmail` parameter to
   `cdk deploy Suas-Staging-WebCert Suas-Staging-Backend` only after that gate and an owner decision allow a cutover.
   These stacks wait for DNS validation and will not finish before then. Do not change name servers to unblock them.
5. **Run the migrate function (manual step 4).**
6. Build the web app (above), then `cdk deploy Suas-Staging-Web`.
7. Run the fixture seed (manual step 6), then smoke-test.
8. **VA remains off until separately accepted.** Before a VA-enabled deploy, provision the LLC-owned
   sandbox secret as described in manual step 7. Pass its ARN in `VaSandboxSecretArn`; there is no
   placeholder secret. After deployment, use only an approved synthetic VA identity for the smoke
   check. `not_configured` indicates an unreadable or malformed key; `AUTHENTICATION_REJECTED` means
   the provider rejected it. Do not read the key back or log request/response bodies.

## Manual steps

1. **Prepare DNS. Do not change name servers.**
   1. Export the zone from the Cloudflare dashboard (the records found by `dig` are listed below, but
      `dig` cannot list a whole zone).
   2. `Suas-Dns` already recreates the mail records found (`resend._domainkey` TXT, `send` TXT and `send` MX) in
      the Route 53 zone. Add by hand anything else in the export that must keep working, inside this zone only.
   3. Record the four values in the `NameServers` output. Do not set them at the registrar.
   4. The nameserver cutover waits for the suas-specs #61 R6.8 gate and an owner decision. Until both are
      recorded, the domain keeps resolving from Cloudflare, and `staging.suasqrf.com` and the apex `suasqrf.com`
      stay on the Worker. A cutover would stop those names until they are recreated: `Suas-Staging-Web` would make
      `staging.suasqrf.com` an alias to CloudFront, and the apex gets no record from this app. The CloudFront
      certificate and API certificate stay pending until that decision. That wait is expected.
2. **Set the sender, and put the Resend API key into the relay secret** (you do this yourself; no tool or agent
   reads or writes the key).
   1. Before the first deploy, store the sender, an address on a domain verified in the Resend account:
      `aws ssm put-parameter --name /suas/staging/email-from --type String --value "<Name> <address>"`.
   2. After the first deploy, store the key in the secret named by the `EmailRelaySecretName` output. Type the
      command yourself so the key stays out of files; a leading space keeps it out of shell history in most shells:
      ` aws secretsmanager put-secret-value --secret-id <EmailRelaySecretName> --secret-string '{"RESEND_API_KEY":"<key>"}'`
   3. No redeploy is needed: the relay reads the secret on its next cold start, and again after a refused send.
   4. To rotate, create a new key in Resend, `put-secret-value` again, then revoke the old one.
3. **Bedrock, only once the owner releases R17 and gives the written OK.** Until then deploy without
   `modelInference`, and the API stays `SUAS_MODEL_INFERENCE_MODE=disabled`. When it is turned on, the operator
   makes the first invocation of the model in the stack's region with an admin role (see "Model inference"). That
   step is not in the template.
4. **Run the migrate function** after every deploy that adds migrations. From a shell with credentials:
   `aws lambda invoke --function-name <MigrateFunctionName output> --cli-binary-format raw-in-base64-out out.json`
   and read `out.json` (`schema_version`, `applied_now`, `app_role`). Until it has run, the API fails closed at
   startup because `SUAS_MIGRATIONS_MODE=validate` finds pending migrations. The first deploy with `suas_app`
   (R21.9) needs this run too, before the API and job worker take traffic: they log in as `suas_app`, which the run
   creates (`app_role: "suas_app"`). The deploy workflow already migrates while they are held at concurrency 0.
   Right after the deploy that creates the Secrets Manager endpoint, the first run can fail with
   `ConfigurationError` "the secret could not be read (TimeoutError)": the endpoint is not answering yet. That
   refusal comes before any database work, so wait 30 s and run it again; the workflow retries it up to 6 times.
   Any other failure is not retried.
5. Accept the AWS BAA in AWS Artifact before any real Veteran data (plan §7). Staging stays synthetic.
6. **Create the fixture registry before the first backend deploy, and seed it after migrating** (synthetic STAGING
   only; skip with `earlyAccess=true`, which retires the fixtures, R21.5). Pick up to ten
   new user ids (`uuidgen | tr A-Z a-z`) and write them under the browser tenant:
   `aws ssm put-parameter --name /suas/staging/fixture-registry --type String --value "00000000-0000-4000-8000-000000000001:<user id>,..."`.
   Also store the mailbox that receives fixture codes (it must exist before the first deploy):
   `aws ssm put-parameter --name /suas/staging/fixture-mailbox --type String --value "<owner mailbox>"`.
   After the migrate function has run, create those users and the fixture Resources:
   `aws lambda invoke --function-name <MigrateFunctionName output> --cli-binary-format raw-in-base64-out --payload '{"action":"seed-staging-fixtures","fixtures":[{"user_id":"<user id>","email":"<name>@example.invalid"}]}' out.json`.
   Every address must be synthetic (`example.com|net|org`, `.invalid`, `.test`, `.example`, `.localhost`) or a
   plus address of the mailbox (`<local>+<tag>@<domain>`, tag `[a-z0-9-]{1,32}`), which is the way to receive codes. The
   action refuses outside STAGING, refuses any other address or any user id not in the registry, checks the
   schema version first, and a re-run creates nothing new. Details:
   [docs/runbooks/aws-staging-fixtures.md](../docs/runbooks/aws-staging-fixtures.md).
7. **Provision VA before enabling it** (separate owner approval; no agent reads or writes the key).
   1. Use an LLC-owned VA sandbox key, not a personal key. Provision it outside CloudFormation through
      the approved secret-entry surface in a same-account, same-region Secrets Manager secret under
      `suas/staging/`. Its JSON property is `SUAS_VA_CONFIRMATION_API_KEY`. Use the AWS managed
      Secrets Manager key; customer KMS encryption needs a separately reviewed decrypt grant.
   2. Verify secret metadata and ownership without returning its value. Deploy the reviewed assembly
      with `-c vaSandbox=true` and `--parameters Suas-Staging-Backend:VaSandboxSecretArn=<complete ARN>`.
      The parameter has no default. This creates the function, not the secret.
   3. The role can read only that exact ARN, in this account, at `AWSCURRENT`. Confirm one approved
      synthetic identity and verify the normalized outcome. An ARN alone does not establish key validity.
   4. Rotate externally. The relay rereads on cold start, at most every five minutes, or after a provider
      authentication rejection. Do not log or commit values.
   5. Disabling `vaSandbox` removes the function and leaves the external secret under its owner's control.
      On transition from the old managed secret, inspect and retain any needed old secret before the
      old CloudFormation resource is removed.

## Records on Cloudflare today

Found with `dig` on 2026-11-05 (zone on `romina.ns.cloudflare.com` and `rustam.ns.cloudflare.com`).

| Name                            | Type | Value                                                                                                                                                                                                                        | Needs recreating in Route 53?                                                                                                                      |
| ------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `suasqrf.com`                   | A    | `104.21.28.254`, `172.67.171.51` (Cloudflare proxy)                                                                                                                                                                          | Not now. A later cutover would take the current site down. This app does not create it. The cutover waits for the R6.8 gate and an owner decision. |
| `suasqrf.com`                   | AAAA | `2606:4700:3035::ac43:ab33`, `2606:4700:3035::6815:1cfe`                                                                                                                                                                     | Same                                                                                                                                               |
| `staging.suasqrf.com`           | A    | same two Cloudflare IPs                                                                                                                                                                                                      | Not now. If a later cutover is approved, the web stack makes `staging.suasqrf.com` an alias to CloudFront. Do not change name servers for this.    |
| `resend._domainkey.suasqrf.com` | TXT  | `p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDrMvHRhU05sXko0q5D1sB8fH9gt051BBQgB46SggGREJahiVsC3/tmMV4QNQjBl5vi5ih8TFNArxy0O/i1pkMnXBBIGgOWDqF3Jrvl8rHAcM98JQuSX+cQggOwo4WrPBMI6aX1RtjTZIcSX2rKiy/g6dXHTqISnj4HAmTpcC13zQIDAQAB` | **Created by `Suas-Dns`.** Public DNS value, not a secret                                                                                          |
| `send.suasqrf.com`              | TXT  | `"v=spf1 include:amazonses.com ~all"`                                                                                                                                                                                        | **Created by `Suas-Dns`**                                                                                                                          |
| `send.suasqrf.com`              | MX   | `10 feedback-smtp.us-east-1.amazonses.com.`                                                                                                                                                                                  | **Created by `Suas-Dns`**                                                                                                                          |

The Cloudflare A and AAAA addresses are Cloudflare edge addresses, so the apex is a proxied record pointing at the
Cloudflare Worker. They cannot be copied into Route 53 as the origin; the apex needs a decision (point it at AWS,
or keep the zone on Cloudflare until then). No apex or `www` TXT, MX or CAA record, no `_dmarc`, and no `www`
record were found; `dig` cannot list a whole zone (AXFR is refused), so export the zone from the Cloudflare
dashboard as prep. Do not change name servers. Any later cutover waits for the suas-specs #61 R6.8 gate and an
owner decision.

## Known risks (unverified offline)

- **Chat push is not in this template.** R6.12 is not accepted. `SUAS_CHAT_PUSH_MODE=disabled`. The push
  adapter remains in `src/realtime/` and is not selected. Chat over REST does not need it.
- **Endpoint availability by zone.** An interface endpoint cannot be created in a zone that does not offer the
  service. If a deploy fails for that reason, pass `-c availabilityZones=us-west-2a,us-west-2b` (or other zones).
  The Lambda endpoint uses the first zone listed.
- **One Lambda endpoint zone.** If that zone fails, email relay invokes fail until it recovers and those sends
  settle `UNDELIVERABLE`, not retried; the relay failure alarms show it (see "Network", "Alarms"). Mitigation: an
  endpoint in the second zone (about $7.30/mo) before any real Veteran data, or sooner if the owner decides.
- **Database connections without RDS Proxy.** Each warm API or job-worker container keeps up to 3 connections
  open, including while Lambda has frozen it, until the container is retired. Reserved concurrency (API 15, job
  worker 2, migrate 1) gives a nominal active-pool budget of 52 (see "Database"); `max_connections` is pinned at 80 and an alarm fires
  at 70. Nothing in the database limits connections per role. The cap also limits staging throughput: past 15 concurrent API requests, Lambda throttles. Every cold
  container opens TLS straight to the instance.
- **Cold starts and the API Gateway limit.** The HTTP API integration times out after 29 seconds. With
  `modelInference=bedrock` an intake turn ends within 24 s or falls back to the form, and each relay invoke is
  aborted at 28 s; a relay cold start counts against those bounds.
- `npm audit` reports a moderate `minimatch` issue bundled inside `aws-cdk-lib` itself; it affects build-time code
  only, and the fix is a CDK upgrade.

## Before production

Not done. Early-access STAGING runs without them, as risks recorded in R21.9(e) (SUAS-specs 0.14.0); all are
required before production (plan §7 gates also apply):

- Secret rotation: none is configured. A new value reaches new containers only (see "Secrets").
- The WebSocket function (not deployed) still reads plain environment variables; give it the runtime secret loader
  and the `suas_app` login before it is deployed.
- A CSP on the web distribution.
- Restore RDS Proxy (or an equivalent connection pooler) for the API and job worker, and place the Lambda interface
  endpoint in every zone the functions run in. Lean synthetic STAGING removed both (R14.1 proposal).
- A customer managed KMS key for the Bedrock guardrail: an owner decision before any real data. Today the
  guardrail uses an AWS owned key, so the execution policy grants no `kms:CreateGrant` or `kms:DescribeKey` for it
  (R17 proposal, reviews 2026-11-24 and 2026-12-01). A customer key needs those grants, scoped to the key and to
  `bedrock.<region>.amazonaws.com`.
