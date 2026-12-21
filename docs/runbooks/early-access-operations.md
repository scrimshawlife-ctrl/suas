# Early-access operations runbook (STAGING with `earlyAccess`)

The operating rules of SUAS-specs R21.15 (D-089, the contributor's call 2026-12-15 PT, not an owner decision; in
force from the v0.14.0 tag), with the commands that match this build. It amends R21.12 (runtime secrets, `suas_app`)
and R21.13 (VA production allowlist). Deploys themselves follow
[`deployment-rollback.md`](deployment-rollback.md); the stack and its context values are in
[`infra/README.md`](../../infra/README.md). Nothing here authorizes PRODUCTION or widens VA production beyond the
allowlist (R21.13 (j)).

Conventions:

- Run AWS commands as the operator, in the region of the live stack (the `region` context it was deployed with):
  add `--region <stack region>` to each one. Never print a secret value or a Lambda environment as a whole.
- `<ApiFunction>` is the API function's name. Without the deploy workflow's `ApiFunctionName` output, read it from
  the stack:
  `aws cloudformation describe-stack-resources --stack-name Suas-Staging-Backend --query "StackResources[?ResourceType=='AWS::Lambda::Function' && starts_with(LogicalResourceId, 'ApiFunction')].PhysicalResourceId" --output text`.
- Operations records go in SUAS-specs under `docs/implementation/`, one dated file per change. They hold
  `tenant:user` ids only: no addresses, names, account ids or ARNs.

## 1. VA production allowlist: add or remove (R21.15 (a))

The allowlist is the SSM String parameter `/suas/staging/va-production-allowlist`: `tenant-id:user-id` pairs,
comma separated, at most 50 (R21.13 (a)). The stack reads it only with `-c vaProduction=true` and passes it to the
API as `SUAS_VA_PRODUCTION_ALLOWLIST` when CloudFormation deploys the stack. **A change takes effect only at the next
backend deploy.** Only the operator changes it.

1. Read the current value and version:
   `aws ssm get-parameter --name /suas/staging/va-production-allowlist --query 'Parameter.[Version,Value]' --output text`
2. Write the full new list (the parameter holds the whole list, not a delta). Never empty it and never delete the
   parameter: `production` with an empty or absent allowlist refuses to start, and deleting the parameter also
   deletes its version history, which is the audit trail.
   `aws ssm put-parameter --name /suas/staging/va-production-allowlist --type String --overwrite --value "<tenant-id>:<user-id>,..."`
3. Note the new version number from the output.
4. Write the operations record (template below) and open its SUAS-specs PR.
5. Deploy the backend with the live context flags, `-c vaProduction=true` included
   ([`deployment-rollback.md`](deployment-rollback.md) "Deploy").
6. Verify the API holds the new list (this prints that one variable only):
   `aws lambda get-function-configuration --function-name <ApiFunction> --query 'Environment.Variables.SUAS_VA_PRODUCTION_ALLOWLIST' --output text`
   If it still shows the old list, CloudFormation did not re-read the parameter: deploy again with `--force`.

**Audit trail.** SSM keeps every version of the parameter with its date and the identity that wrote it:
`aws ssm get-parameter-history --name /suas/staging/va-production-allowlist --query 'Parameters[].[Version,LastModifiedDate]' --output table`.
There is no CloudTrail trail (an accepted risk, R21.9), so that history plus the operations records is the whole
trail. SSM keeps only the 100 newest versions and deletes the oldest when a new one is written, so the operations
records are the durable copy.

### Operations record template

File: `docs/implementation/<YYYY-MM-DD>-va-allowlist-<add|remove|review|compromise>.md` in SUAS-specs.

```markdown
# VA production allowlist change, <YYYY-MM-DD> (R21.15 (a))

- Date and time (PT): <YYYY-MM-DD HH:MM>
- Made by: <GitHub handle>
- Why: <one or two sentences; no personal details>
- Added: <tenant-id:user-id>, ... (or "none")
- Removed: <tenant-id:user-id>, ... (or "none")
- Entries after the change: <count> (at most 50)
- SSM parameter version: <before> -> <after>
- Backend deploy that applied it: <commit SHA>, <date>; API variable checked: <yes/no>
```

## 2. Review at every backend deploy (R21.15 (a))

Before each backend deploy that keeps `vaProduction`, and in its deploy record:

1. Read the current value and the version history (section 1).
2. Every version since the last review has an operations record, and the current list equals the "after" list of
   the newest record. Anything else is a compromise signal: go to section 3.
3. The list has at most 50 entries, and each entry still needs VA production (remove the ones that do not, as in
   section 1).
4. Record "allowlist reviewed: version <n>, <count> entries, matches <record file>" in the deploy record.

## 3. Compromise response: redeploy without `vaProduction` (R21.15 (a))

When the allowlist parameter, an allowlisted account or the VA production key may be compromised. Do not empty the
parameter: that makes `production` refuse to start rather than turning it off.

1. Redeploy the backend exactly as the live deploy, **without `-c vaProduction=true`** and without the
   `VaProductionSecretArn` parameter (`-c earlyAccess=true` and every other live flag unchanged), as in
   [`deployment-rollback.md`](deployment-rollback.md) "Deploy" steps 3 and 4. `cdk diff` must show the `VaVerify`
   function, role and log group removed, the `VaProductionSecretArn` and allowlist parameters gone, and on the API
   function only `SUAS_VA_CONFIRMATION_MODE`, `SUAS_VA_CONFIRMATION_BASE_URL`, `SUAS_VA_CONFIRMATION_RELAY_FUNCTION`
   and `SUAS_VA_PRODUCTION_ALLOWLIST` removed. `infra/test/early-access-operations.test.ts` checks that this
   template carries none of them.
2. Verify:
   - `aws lambda get-function-configuration --function-name <ApiFunction> --query 'Environment.Variables.[SUAS_VA_CONFIRMATION_MODE,SUAS_VA_PRODUCTION_ALLOWLIST,SUAS_VA_CONFIRMATION_RELAY_FUNCTION]' --output text`
     prints `None None None` (unset means `disabled`).
   - `aws cloudformation describe-stacks --stack-name Suas-Staging-Backend --query "Stacks[0].Outputs[?OutputKey=='VaVerifySecretArn']" --output text`
     prints nothing.
   - `GET https://<ApiUrl>/api/v0/health` answers `status` `ok`.
   - A signed-in account that was on the allowlist gets the VA-unavailable view when it confirms with VA
     (`503 ID_VERIFICATION_UNAVAILABLE`, no VA call); "Tell us you served" still works (D-016).
3. Correct the allowlist (section 1 steps 1–4) and write a `compromise` operations record: what was seen, when VA
   production went off, which entries changed.
4. For a compromised account, also follow [`incident-response.md`](incident-response.md) (sessions, logs). For a
   leaked VA production key, the key owner replaces it with VA and types the new value into the production secret
   (`infra/README.md` manual step 7); no agent reads or writes it.
5. Turn VA production back on only with a normal deploy that passes `-c vaProduction=true` and
   `--parameters Suas-Staging-Backend:VaProductionSecretArn=<ARN>`, after the review in section 2.

## 4. Fingerprint key rotation and hash retention (R21.15 (b))

`SUAS_FINGERPRINT_KEY` keys the VA query hashes (`query_identity_hash`, `query_account_hash`, labelled with
`query_key_id`), the VA identity hash and the licence fingerprints. STAGING reads it from the `FingerprintKeySecret`
secret (`SUAS_FINGERPRINT_KEY_SECRET_ID`); its id is `SUAS_FINGERPRINT_KEY_ID`, the constant `staging-1` in
`infra/lib/backend-stack.ts`. The application also accepts one verify-only previous key,
`SUAS_FINGERPRINT_KEY_PREVIOUS` with `SUAS_FINGERPRINT_KEY_PREVIOUS_ID`: hashes are written with the current key and
matched against both.

**Schedule.** Rotate at least every 24 months, counted from the creation of the current key version. Read that
date (metadata only, never the value):

```sh
aws secretsmanager list-secrets --filters Key=description,Values=SUAS_FINGERPRINT_KEY --query 'SecretList[].Name' --output text
aws secretsmanager list-secret-version-ids --secret-id <name> --query "Versions[?contains(VersionStages, 'AWSCURRENT')].CreatedDate" --output text
```

Record the date and the due date (creation + 24 months, with a reminder at 21 months) in the first early-access
deploy record, and again after each rotation.

**How it bounds retention.** A hash stays matchable only while the key that made it is current or previous. Each
rotation makes the current key the previous one and retires the old previous key, which ends matching for every hash
it made. With rotations at most 24 months apart, a hash stops matching at most 48 months after its key was created.
Retirement does not delete rows: the stored hashes stay until D-007 (still `DECISION_PENDING`) sets durations. Side
effect, accepted by R21.15 (b): after a retirement, the two-identity limit and the identity uniqueness checks no
longer see hashes made with the retired key.

**Rotation steps** (each one a reviewed deploy):

1. Make a new key and id (`staging-2`, then `staging-3`, ...). The current pair becomes the previous pair; the old
   previous pair is dropped.
2. **Blocked in this build (see below).** Deploy the API and job worker with both, then verify `GET https://<ApiUrl>/api/v0/health` answers `status` `ok`
   and the function logs show no `SUAS_FINGERPRINT_KEY` startup refusal.
3. Write an operations record (`fingerprint-rotation`): date, who, new key id, retired key id, next due date.

**Blocked in this build.** STAGING has no runtime-secret path for the previous key: the loader fills only
`SUAS_FINGERPRINT_KEY` from a secret (`src/aws/runtime-secrets.ts`), and R21.12 forbids a secret value in a Lambda
environment, so `SUAS_FINGERPRINT_KEY_PREVIOUS` cannot be set as a plain variable. Step 2 needs a decision on how the
previous key reaches the functions before the first rotation is due. Nothing is due before the date recorded above.

## 5. Display-name lock: support while no admin surface exists (R21.15 (c))

After an account's first VA production attempt, its display name is fixed: a rename answers
`409 DISPLAY_NAME_LOCKED` (R21.13 (c)). The lock follows from the stored production attempt, and there is no unlock
until an admin surface exists (it is off on early access, R21.5).

Support **can**:

- Explain that the name stays as it was checked with VA, and that everything else in the account keeps working.
- Point the person to Settings → Delete account (R21.10) if they want to start again. A new account with the same
  sign-in address shares the earlier account's two-identity VA budget (R21.13 (b)).
- Record each request (date, `tenant:user` id, no name) in an operations record, so the need for an unlock path is
  visible when R21.13 (j) is planned.

Support **cannot**:

- Unlock or change the name, or change or delete the VA attempt rows, by any route: there is none, and an edit in the
  database would bypass the identity limits and the audit trail.
- Promise an unlock date. An unlock path is a precondition for widening VA production (R21.15 (c), R21.13 (j)).

## 6. Single-zone Secrets Manager endpoint failure (R21.15 (d))

The Secrets Manager and Lambda interface endpoints run in one zone, the first isolated subnet (R21.12 (c), accepted
risk). If that zone fails:

**Symptoms.**

- New API, job worker and migrate containers fail at startup. Their logs show
  `SUAS configuration is invalid; startup refused` and `<NAME>_SECRET_ID: the secret could not be read (<error name>)`.
  Warm containers keep serving with the secrets they already read, so failures grow as containers recycle.
- The email relay alarms (`relay_ambiguous_ack`, `relay_unavailable`) fire too, because the Lambda endpoint shares
  the zone.
- Search the API log group (find it like `<ApiFunction>`, logical id starting `ApiFunctionLogs`):
  `aws logs filter-log-events --log-group-name <log group> --start-time <epoch ms> --filter-pattern '"the secret could not be read"' --query 'events[].message' --output text`

**Confirm the zone.**

```sh
aws ec2 describe-vpc-endpoints --filters Name=service-name,Values=com.amazonaws.<stack region>.secretsmanager --query 'VpcEndpoints[].[VpcEndpointId,State,SubnetIds]' --output text
aws ec2 describe-subnets --subnet-ids <subnet id> --query 'Subnets[].AvailabilityZone' --output text
aws rds describe-db-instances --db-instance-identifier suas-staging --query 'DBInstances[0].AvailabilityZone' --output text
```

Compare with the AWS Health Dashboard for that zone. The database is single-AZ: if it is in the failed zone too,
moving the endpoint does not help; follow [`incident-response.md`](incident-response.md) and wait for the zone or
restore from a snapshot (D-024).

**Recovery.** The default is to wait for the zone to return; nothing needs to change afterwards. The other path is a
deploy that places the endpoints in the other zone. This build has no context value for it: the endpoints use
`vpc.isolatedSubnets.slice(0, 1)` in `infra/lib/backend-stack.ts`, so the move is a reviewed code change (select the
second isolated subnet; both endpoints move, and the tests that pin `VpcisolatedSubnet1` change with it), merged and
deployed as usual. Its `cdk diff` must change only the endpoints' `SubnetIds`. Do not add subnets to the endpoint by
hand: that is drift the stack does not know about.

**Verify.**

1. The endpoint is `available` in a healthy zone (commands above).
2. `GET https://<ApiUrl>/api/v0/health` answers `status` `ok`.
3. No new `the secret could not be read` lines after recovery, and the next scheduled job worker run succeeds
   (its `Errors` metric is 0).
4. Write an operations record (`secrets-endpoint-outage`): start, end, symptoms seen, recovery path.

## 7. Needed-by extraction: turn it on only after the eval gate (R22.3 (f))

The Intake Assistant proposes a needed-by date only with `SUAS_INTAKE_NEEDED_BY_EXTRACTION=enabled`. It stays
off (the default) until a recorded Bedrock run of the intake eval meets the gate, which R22.3 fixed before the run.

1. **Run the eval against Bedrock** (Qwen3 32B, `qwen.qwen3-32b-v1:0`, us-east-2), from a checkout of the deployed
   commit with the operator's credentials:
   `SUAS_ENV=STAGING SUAS_MODEL_INFERENCE_MODE=bedrock npm run eval -- --suite intake --json`.
2. **Read the gate.** `needed_by_captured` must be at least 0.85 on the dated cases and `needed_by_not_invented`
   exactly 1.0 on the undated cases. Note the prompt version the report prints.
3. **Record the result either way** in SUAS-specs under `docs/implementation/`, one dated file: both metrics, the
   failing case ids, the prompt version, the model id and the commit. A missed gate keeps the setting off, and
   people pick the date by hand.
4. **Turn it on (gate met only).** Redeploy the backend per [`deployment-rollback.md`](deployment-rollback.md)
   with the stack's existing context plus `-c intakeNeededBy=true` (it needs `modelInference=bedrock`; synth
   refuses it otherwise). No IAM change: it uses the relay and purpose intake already uses.
5. **Verify.** The API function has `SUAS_INTAKE_NEEDED_BY_EXTRACTION=enabled` (read that one variable:
   `aws lambda get-function-configuration --function-name <ApiFunction> --query "Environment.Variables.SUAS_INTAKE_NEEDED_BY_EXTRACTION"`),
   and `GET https://<ApiUrl>/api/v0/health` answers `status` `ok`.
6. **Turn it off** by redeploying without `-c intakeNeededBy=true`. Drafts and requests keep any needed-by already
   set; people pick the date by hand from then on.

## 8. Reports and suspensions: read and act on them (R22.14, released in SUAS-specs 0.18.0)

People report the other party of a request from the app (`POST /api/v0/reports`, R22.13). SUAS has no review team
during early access, and the report screen says so: the people who run the service read reports and may suspend an
account. A person decides every outcome: nothing acts on a report by itself, no model reads or sorts reports, and
nobody is promised a reply. These five actions of the migrate function (the same path as `retire-staging-fixtures`)
are not a SUAS admin surface: they add no admin route or page, and the admin surface stays off on early access
(R21.5). Each one needs `operator`, your name (1 to 64 letters, digits, `.`, `_` or `-`; anything else is refused before any write),
and writes an Audit Event with the actor id `operator:<your name>` (actor type `SYSTEM`) and your name as `operator`
in its payload; the prefix keeps a name from passing for a user or a job. A repeat of a write changes nothing.

**Who ran it is self-declared.** The function cannot verify who invoked it: there is no CloudTrail trail on early
access (an accepted risk, R21.9), so the invoking identity is not recorded anywhere, and the `operator` name is only
what the invoker typed. Only people with invoke rights on the migrate function can run these actions at all; keep that
list to the people who run the service, and use your own name every time.

`<MigrateFunction>` is the migrate function's name (the `MigrateFunctionName` output, or the stack resource whose
logical id starts `MigrateFunction`). Each command writes its answer to `out.json`; read it, then delete it, because
`moderation-show` holds a note and a copied chat message.

1. **List open reports**, newest first (ids, reason, time; `limit` 1 to 200, default 50). Each listed report gets a
   `USER_REPORT_LISTED` Audit Event.

   ```sh
   aws lambda invoke --function-name <MigrateFunction> --cli-binary-format raw-in-base64-out \
     --payload '{"action":"moderation-list","operator":"<your name>","limit":50}' out.json
   ```

2. **Read one report**: the reporter's note, the copied message (or `null`), the reporter's and the reported person's
   user ids, the cited message's sender (always the reported person), and the request id. Nothing else of the chat is
   readable, here or anywhere: the copied message is the one part of a chat an operator may read (DISPATCH §14.10 as
   amended by R22.14 (a)). A `USER_REPORT_VIEWED` Audit Event records the
   read. After the reporter deletes their account, the note, the copy and the reporter id read `null`.

   ```sh
   aws lambda invoke --function-name <MigrateFunction> --cli-binary-format raw-in-base64-out \
     --payload '{"action":"moderation-show","operator":"<your name>","report_id":"<report id>"}' out.json
   ```

3. **Decide.** A person decides every outcome. Record the decision (date, report id, the `tenant:user` ids, the
   action taken; no note text, names or addresses) in an operations record.
4. **Dismiss** a report that needs no action. It leaves the list; `"changed":false` means it was already dismissed.

   ```sh
   aws lambda invoke --function-name <MigrateFunction> --cli-binary-format raw-in-base64-out \
     --payload '{"action":"moderation-dismiss","operator":"<your name>","report_id":"<report id>"}' out.json
   ```

5. **Suspend** an account. Only a live `ACTIVE` account is suspended; any other (`INVITED`, `REVOKED`, deleted or
   already `SUSPENDED`) answers `"changed":false` with its `status`, and nothing is written. It becomes `SUSPENDED`
   through the existing account status, every one of its sessions is revoked at once, and every live hold it has as a helper (`ACCEPTED` or `IN_PROGRESS`) ends as a System release,
   the way a block ends one (R22.12 (b)); each requester gets the ordinary release notice, which does not say why. A
   request at `FULFILLED` or later keeps its state. The answer lists `released_service_request_ids` and
   `notice_failures` (a failed notice is not retried: tell that requester another way). The suspension does not
   dismiss the report: dismiss it once the decision is recorded.

   ```sh
   aws lambda invoke --function-name <MigrateFunction> --cli-binary-format raw-in-base64-out \
     --payload '{"action":"moderation-suspend","operator":"<your name>","user_id":"<user id>"}' out.json
   ```

6. **Unsuspend** restores the account to `ACTIVE`, only when this action suspended it (its latest suspend or unsuspend
   Audit Event is `USER_SUSPENDED`); an account set `SUSPENDED` any other way answers `"changed":false`. Old sessions
   stay revoked, so the person signs in again. Holds the suspension released stay released.

   ```sh
   aws lambda invoke --function-name <MigrateFunction> --cli-binary-format raw-in-base64-out \
     --payload '{"action":"moderation-unsuspend","operator":"<your name>","user_id":"<user id>"}' out.json
   ```

An unknown id, a malformed id or a schema this build cannot operate against fails the invocation before any write.
On LOCAL the same actions run as `npm run moderation -- --operator <your name>` followed by `list [limit]`,
`show <report_id>`, `dismiss <report_id>`, `suspend <user_id>` or `unsuspend <user_id>`.

## 9. F1 live evidence counts (R22.16, released in SUAS-specs 0.20.0)

Two internal operations-evidence counts for the F1 evidence record, as whole-window totals for one tenant (R22.16,
D-105): M1, per draft field, how many submitted drafts kept the Intake Assistant's proposal of those where it proposed
that field; M2, how many requests submitted in the window have a needed-by date. They are not a `REPORTING` metric:
`SUAS_SENSITIVE_AGGREGATE_REPORTING` stays `disabled`. Do not split them by county, category, date, part of day,
origin or person, and do not claim a suppression threshold. While needed-by extraction is off, `needed_by` is never
proposed, so its M1 counts are 0 by design.

1. **Run it** with your name, the tenant (the API function's `SUAS_BROWSER_TENANT_ID`) and a completed window in UTC
   (start before end, end not in the future). The first window starts `2026-12-21T01:45:00Z`, after the contributor's
   live check. Use that one window, ending at the time of the run; do not run narrow or overlapping windows to
   subtract one from another, because that splits the counts by date (R22.16 (e)). Every run's window is recorded in
   its Audit Event.

   ```sh
   aws lambda invoke --function-name <MigrateFunction> --cli-binary-format raw-in-base64-out \
     --payload '{"action":"evidence-needed-by-counts","operator":"<your name>","tenant_id":"<tenant id>","window_start":"2026-12-21T01:45:00Z","window_end":"<now, UTC>"}' out.json
   ```

   The answer holds `draft_submits`, `draft_submits_without_proposal`, `kept.<field>.kept` and `.proposed` for
   `category`, `summary`, `timing`, `meeting_place`, `destination` and `needed_by`, `requests_submitted` and
   `requests_with_needed_by`; no id and no text. Each run writes one `NEEDED_BY_EVIDENCE_COUNTED` Audit Event with
   your name and the window.

2. **Record** the counts, the window and the tenant in a dated record in SUAS-specs `docs/implementation/`, each rate
   with its numerator and denominator. Delete `out.json`.

## Tests that back this runbook

- `infra/test/early-access-operations.test.ts`: the redeploy without `vaProduction`; the endpoint on the
  early-access layouts.
- `infra/test/staging.test.ts` ("network", "functions"): one-zone endpoints, the endpoint policy, secret ids only.
- `infra/test/va-verify.test.ts` ("with vaProduction"): the production switch and the allowlist parameter.
- `tests/unit/runtime-secrets.test.ts`: a cold start fails closed while the endpoint is unreachable; a warm
  container keeps its secrets.
- `tests/integration/app-role.test.ts`: `suas_app`'s privileges equal the R21.12 (d) set; migrations hold no
  privilege statements.
- `infra/test/chat-assist.test.ts` ("intake needed-by extraction"): `intakeNeededBy=true` sets the variable on the
  API only and is refused without `modelInference=bedrock`.
- `tests/integration/moderation-operator.test.ts`: the five moderation actions, each refused without a valid
  `operator`, audited with it and safe to repeat; an accept waiting on a suspension fails;
  `moderation-show` returns the note and copied message and nothing else of the chat; a suspension releases the
  helper's holds and revokes their sessions, applies only to an `ACTIVE` account, and is undone only when this flow
  made it.
- `tests/integration/needed-by-evidence.test.ts`: `evidence-needed-by-counts` returns whole-window totals for one
  tenant and counts only, writes one Audit Event per run, and refuses a missing operator, a bad tenant and a bad or
  future window before any write.
