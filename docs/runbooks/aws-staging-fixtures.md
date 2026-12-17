# AWS STAGING fixture users and Resources

R11.5 (suas-specs #75, released in 0.10.0). Applies to the AWS CDK staging in `infra/` only.
STAGING admits only explicitly provisioned synthetic principals (D-052, ENVIRONMENT.md §3, released in 0.8.0).
The database is in isolated subnets with no bastion, so the migrate function seeds it.

## What the seed does

`{"action":"seed-staging-fixtures"}` on the migrate function (`src/aws/migrate-lambda.ts`,
`src/staging/fixture-seed.ts`):

- refuses unless `SUAS_ENV=STAGING` and real external effects are off;
- refuses, before any write, an address that is neither synthetic nor a plus address of the fixture mailbox
  (below), a user id that is not in
  `SUAS_STAGING_FIXTURE_REGISTRY`, a registry user with no address, or a repeated id or address;
- checks the database schema version, then in one transaction:
  - creates each registry user with its registry id, `ACTIVE`, county `SANTA_CLARA` (an existing user is set
    `ACTIVE` and given the county if it has none; one with another address is refused);
  - drafts and publishes four synthetic Resources (one per category, names ending in "(synthetic)", source link
    `https://fixtures.example.invalid/suas-staging-resources`) through the Resource Draft publish
    (RESOURCES.md §5.1). The reviewer of record is `staging-fixture-publisher@example.invalid`, a `SUSPENDED`
    user outside the registry that can never sign in.
- A re-run creates nothing new. The result lists counts and the seeded `tenant-id:user-id` pairs, never addresses.

It does not mark anyone verified, and it seeds no SUAS admin. A seeded user can help others at once. To request
help, the user opens the request gate the same way anyone does: VETERAN_VERIFICATION.md §21 (released in 0.10.0)
opens it for a `VERIFIED` row of any of its methods, and a `VERIFIED` `SELF_ATTESTATION` row is written by
`POST /api/v0/veterans/me/verification/commands/self-attest` ("Tell us you served" on the web Verify page;
`src/http/routes/veterans.ts`). That works on STAGING whatever the VA mode, unless the user holds an unlifted
`REVOKED` row.

## Fixture addresses and sign-in codes (R11.7)

R11.7 (specs #75, released in 0.10.0). Sign-in on STAGING is an emailed code, and a synthetic
address (`@example.invalid`) never receives mail. So a fixture address may also be a plus address of the one real
mailbox stored in `/suas/staging/fixture-mailbox`:

- Address form `<local>+<tag>@<domain>`, where `<local>@<domain>` is the mailbox (case does not matter) and the
  tag is 1-32 of `a-z`, `0-9`, `-`.
- Pick one tag per fixture and say what it is for, for example `vet1`, `vet2`, `helper1`. Each tag is a separate
  SUAS user; two fixtures cannot share one address.
- A mailbox that supports plus addressing delivers every plus address to it, so all fixture codes arrive in the
  owner's inbox, addressed to the tagged form. Sign in on the web app with the tagged address and read the code there.
- The bare mailbox is never accepted, so the owner's own address is never a fixture user.
- Keep the mailbox out of the repository: it lives only in SSM (and, after deploy, in the Lambda configuration).

Synthetic addresses still work for fixtures that never need to sign in.

## Steps

1. Pick up to ten user ids and store the registry (identifiers only) before the first backend deploy:

   ```sh
   T=00000000-0000-4000-8000-000000000001   # the browserTenantId context
   aws ssm put-parameter --name /suas/staging/fixture-registry --type String \
     --value "$T:$(uuidgen | tr A-Z a-z),$T:$(uuidgen | tr A-Z a-z)"
   ```

   Store the mailbox that receives the codes the same way (one plain address, no `+tag`):

   ```sh
   aws ssm put-parameter --name /suas/staging/fixture-mailbox --type String --value "<owner mailbox>"
   ```

   To change either later, `--overwrite` and redeploy `Suas-Staging-Backend`: CloudFormation reads the values at
   deploy. An invalid value makes every function fail its config check at start.

2. Deploy, then run the migrate function with no payload (infra/README.md manual step 4).
3. Seed, with one address per registry user (a plus address of the mailbox, or synthetic):

   ```sh
   aws lambda invoke --function-name <MigrateFunctionName output> \
     --cli-binary-format raw-in-base64-out \
     --payload '{"action":"seed-staging-fixtures","fixtures":[{"user_id":"<id 1>","email":"<local>+vet1@<domain>"},{"user_id":"<id 2>","email":"<local>+helper1@<domain>"}]}' \
     out.json
   cat out.json
   ```

   A refusal fails the invocation (`FunctionError` in the CLI output, the message in `out.json`) and writes nothing.

## Early access mode (R16, released in SUAS-specs 0.11.0; R21, SUAS-specs 0.14.0)

Round 16 (R16.1–R16.5) is released in SUAS-specs 0.11.0 as D-065 as the public demo. R21.2 (SUAS-specs 0.14.0)
renames it early access: `SUAS_EARLY_ACCESS` and the `SUAS_EARLY_ACCESS_*` caps replace `SUAS_PUBLIC_DEMO` and
`SUAS_PUBLIC_DEMO_*`, and startup refuses any of the old names. Do not deploy it while the STAGING maintenance
order (SUAS-specs #113) stands; only the owner lifts it.

- Turn it on with `cdk deploy Suas-Staging-Backend -c earlyAccess=true`, and build the web app with
  `VITE_SUAS_EARLY_ACCESS=enabled` (noindex and `robots.txt` only; a build with the retired
  `VITE_SUAS_PUBLIC_DEMO` set fails). Deploying without the context turns it off again. The old `publicDemo`,
  `publicDemoThrottleRate` and `publicDemoThrottleBurst` context keys fail synth, naming the new key (R21.2).
- Fixtures are retired on early access (R21.5): the stack passes no `SUAS_STAGING_FIXTURE_REGISTRY` or
  `SUAS_STAGING_FIXTURE_MAILBOX` and does not read `/suas/staging/fixture-registry` or
  `/suas/staging/fixture-mailbox`, so those SSM parameters may be emptied or deleted. The seed steps above are for
  synthetic STAGING only. The same context also sets the approved crisis copy, `SUAS_SUPPORT_SIGNAL_MODE=disabled`,
  `manual` food, shelter and transportation adapters, and refuses `vaSandbox` (infra/README.md "Early access").
- Anyone can sign up with their own address and receive a code; the fixture registry and the plus-address rule no
  longer limit who signs in or who receives mail. Registered fixture users and their sessions keep working.
- `demo_acknowledged` on `POST /api/v0/auth/challenges` is deprecated and ignored for one release (R21.3, SUAS-specs
  0.14.0): `true`, `false` or absent all get the usual `202`, and it is no longer recorded in the sign-up audit.
- The `/app` HTML sign-in is off: `POST /app/auth/challenges` and `POST /app/auth/verify` answer `503` with a page
  that points to the web app, and create no challenge. Sign-in and sign-up go through the web app only.
- Abuse bounds (owner review on #363). API Gateway throttles `POST /api/v0/auth/challenges` and
  `POST /app/auth/challenges` at `-c earlyAccessThrottleRate` rps (default 2) and `-c earlyAccessThrottleBurst`
  (default 5) each, as best-effort defence in depth. The app then enforces its own settings, each a positive integer
  (an invalid value stops startup):

  | Setting                                    | Default | Bound                                                                                                                                                               |
  | ------------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `SUAS_EARLY_ACCESS_DAILY_SIGNUP_CAP`       | `200`   | New addresses (no account yet) sent a sign-up code per day, all together. Existing users are never blocked by it. Audit `SIGN_UP_CAP_REACHED`.                      |
  | `SUAS_EARLY_ACCESS_ADDRESS_DAILY_CAP`      | `5`     | Email challenges (EMAIL_OTP or MAGIC_LINK) per day to one address, with or without an account; `+tag` variants share one budget. Audit `ADDRESS_DAILY_CAP_REACHED`. |
  | `SUAS_EARLY_ACCESS_ROUTE_LIMIT_PER_MINUTE` | `120`   | Challenge requests per minute over both challenge routes. Over it: `429 RATE_LIMITED` with `Retry-After`.                                                           |

  Over either daily cap the answer is still `202` and nothing is sent, for a known and a new address alike. Accepted
  residuals under D-065: anonymous requests can block a known demo account's sign-in until the next UTC day (the
  per-address cap), and because the shared sign-up cap counts only addresses with no account, a caller near it can
  tell whether one address has an account.
  Every counter subject is a keyed `hmac1:` digest (AUTH.md §3), never the address.

- Any request whose path holds a `%` and, lower-cased and decoded until stable (a path still changing after 10 rounds counts as
  one), starts with
  `/api/v0/auth` or `/app/auth` answers `404` before routing (for example `/api/v0/auth/%63hallenges`,
  `/api/v0/auth%2Fchallenges` or `/api/v0/auth/%2563hallenges`), so no path variant skips the API Gateway route
  throttle.
- VA confirmation and the licence review stay fixture-only: a non-fixture account gets
  `503 ID_VERIFICATION_UNAVAILABLE` from `POST /api/v0/veterans/me/verification/va/confirm`, the VA sandbox OAuth
  routes, and `GET`/`POST /api/v0/veterans/me/verification/licence` and its `commands/dispute`. On the licence
  uploads the refusal comes before the body is read. Self-attestation still works.
- The email relay opens its allowlist only with both `SUAS_EARLY_ACCESS=enabled` and `SUAS_ENV=STAGING`; the
  `earlyAccess` context sets both on it.
- Real email addresses are then stored in the STAGING database. Since R21.4 (SUAS-specs 0.14.0) accounts are kept
  until the user deletes them with `POST /api/v0/me/commands/delete-account` (`src/http/routes/me.ts`,
  `src/privacy/account-deletion.ts`). In one transaction it:
  - records a `DELETION_REQUEST` Audit Event (actor `USER`, `fulfillment: USER_DELETE_ACCOUNT`, no address);
  - soft-deletes the user (status `REVOKED`), which releases its VA and licence identifiers, and revokes every session,
    the sending one included;
  - clears `users.email`, `phone` and `display_name`, deletes its sign-in challenges, clears the destination of its
    notifications, and marks trusted contacts it owns or joined as `REMOVED` with a placeholder invite address and
    relationship label (R21.15 (g)).
    Unowned challenges and notifications for its address lose the address too. Rows linked to another account stay
    that account's: an invitation another Veteran sent to the address is unchanged.

  It answers `409 ACCOUNT_DELETION_BLOCKED` with `Retry-After` while a VA confirmation try or licence submission of
  the user is inside its 24-hour window, since those limits count per user id and a new sign-up would reset them.
  It answers `403 REAUTHENTICATION_REQUIRED` unless the session comes from a sign-in in the last 10 minutes
  (R21.10), so the user of an older session signs in again first.
  Audit, Domain and consent events are kept. The R16.5(b) `staging_demo_retention` sweep is retired. Its housekeeping
  stays as the `auth_challenge_housekeeping` worker sweep on STAGING (`src/auth/challenge-housekeeping.ts`): it
  deletes challenges with no account (refused or over-cap sign-ups) older than 7 days and rate-limit windows older
  than 2 days, and logs counts only (`challenges_deleted`, `rate_limit_windows_deleted`), never an address.
  Known gap: consent grants owned by a deleted account stay `ACTIVE` (the account cannot sign in). Rate-limit
  counters hold only keyed `hmac1:` subjects (AUTH.md §3); a plaintext counter left from before that change is
  deleted once its window is 2 days old.

## Retire the fixtures before early access (R21.5)

R21.5 (SUAS-specs 0.14.0): early-access STAGING launches with no synthetic fixtures and an empty resource directory.
While `SUAS_EARLY_ACCESS=enabled`, `seed-staging-fixtures` is refused before any write. The early-access stack no
longer passes `SUAS_STAGING_FIXTURE_REGISTRY` to its functions, so pass the registry in the invoke payload as
`fixture_registry` (same `tenant-id:user-id,...` format and checks, identifiers only; without it the function's own
variable is used):

```sh
REGISTRY=$(aws ssm get-parameter --region us-east-2 --name /suas/staging/fixture-registry \
  --query Parameter.Value --output text)
aws lambda invoke --region us-east-2 --function-name "$MIGRATE_FUNCTION" \
  --cli-binary-format raw-in-base64-out \
  --payload "{\"action\":\"retire-staging-fixtures\",\"fixture_registry\":\"$REGISTRY\"}" out.json
cat out.json
```

`retire-staging-fixtures` (`src/staging/retire-fixtures.ts`):

- refuses unless `SUAS_ENV=STAGING`, refuses a malformed `fixture_registry`, then checks the schema version;
- in one transaction, sets each `PUBLISHED` Resource Draft under the fixture source link
  `https://fixtures.example.invalid/suas-staging-resources` to `REJECTED`, deletes its Resource and records a
  `STAGING_FIXTURE_RETIRED` Audit Event;
- soft-deletes every live registry principal and the `staging-fixture-publisher` account with the same scrub as
  account deletion, each with a `DELETION_REQUEST` Audit Event (actor `SYSTEM`, `retire_staging_fixtures`);
- returns `resources_retired` and `principals_retired`.

On live STAGING expect `"resources_retired":4` and `principals_retired` equal to the live registry users plus the
publisher (at most 5 with the current registry); a re-run returns `0` for both and writes no Audit Event. The action
does not write SSM: after the run the operator empties or deletes `/suas/staging/fixture-registry` (and
`/suas/staging/fixture-mailbox`).

## Check-In questionnaire

A Check-In starts only against a published questionnaire (SUAS-specs CHECKINS.md §5). The released
`qv-001` is published by the local seeds, and STAGING has no administrator to publish it. Without it,
every Check-In start answers `422`. Publish it once with the migrate function; it needs no fixture
addresses, and a second run changes nothing:

```sh
aws lambda invoke --region us-east-2 --function-name "$MIGRATE_FUNCTION" \
  --cli-binary-format raw-in-base64-out --payload '{"action":"publish-check-in-questionnaire"}' out.json
```

Expect `{"action":"publish-check-in-questionnaire","environment":"STAGING","questionnaire_version":"qv-001","published_now":true}`
the first time, and `"published_now":false` after. It refuses outside STAGING and with an empty registry. The
publisher is the synthetic fixture publisher account that owns the fixture Resources.

## Note

Plus-addressed codes need the STAGING email provider (Resend through the email relay, suas #305) to be
configured; with email disabled no code is sent to any address.
