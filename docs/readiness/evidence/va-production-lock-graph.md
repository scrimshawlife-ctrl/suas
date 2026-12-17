# VA production lock graph (R21.13 (k), review of suas #411)

Every lock the VA confirmation paths take, in the order each path takes them. It backs the 3-line
lock-order comment in `src/identity/va-confirmation-store.ts` and the "lock order" tests in
`tests/integration/va-confirmation.test.ts`.

## Locks

| Name | What it is | Taken by |
| ---- | ---------- | -------- |
| P | `pg_advisory_xact_lock(hashtext('va-confirmation:<tenant>:<user>'))`, one per person | `lockPerson` |
| U | the person's `users` row (`FOR SHARE`, `FOR UPDATE`, or the row lock of an `UPDATE`) | see below |
| T | `pg_advisory_xact_lock(hashtext('va-production-cap'), hashtext(<tenant>))`, one per tenant | `lockTenantBudget` |
| R | row locks on `veteran_verifications` rows, and waits on their unique indexes | see below |

All are transaction-scoped and released at `COMMIT` or `ROLLBACK`. Every transaction runs at
`READ COMMITTED` (`withTransaction` sets no level), so a count taken after a lock is granted sees
every write committed before it.

## Takers, in order

| Path (code) | Order |
| ----------- | ----- |
| Begin a VA attempt (`beginVaAttempt`) | P, then U `FOR SHARE` (`lockActiveUser`), then R on the person's own stale `PENDING` rows, then T (production only), then the `PENDING` insert (R; its foreign key takes `FOR KEY SHARE` on U, already held) |
| Settle a VA attempt (`settleVaAttempt`) | P, then R on its own `PENDING` row; may wait on `veteran_verifications_verified_identity_key` for another person's uncommitted `VERIFIED` row of the same identity. Reads `users` without a lock |
| Self-attest (`selfAttestVeteranStatus`, inside `runIdempotentCommand`) | idempotency record row, then P, then the insert (R; `FOR KEY SHARE` on U) |
| Rename (`changeUserDisplayName` with `assertDisplayNameChangeAllowed` as `before`) | P, then U `FOR UPDATE` |
| County change (`changeUserCounty`) | U `FOR UPDATE` only |
| Account deletion (`softDeleteUser`, `fulfillSyntheticDeletion`) | U (the `UPDATE` of `deleted_at`), then R through the triggers `users_release_identity_on_delete` and `users_release_licences_on_delete` |
| Licence submit (`submitLicence`) | its own advisory lock `licence-review:<tenant>:<user>` (not P), then U `FOR SHARE` |
| Outage cooldown (`acquireVaCall`, `recordVaCallOutcome`) | one `va_outage_cooldown` row, in its own statement before begin and after settle; never nested in them |

## Why there is no cycle

A deadlock needs one transaction to wait for a lock while holding a lock the other waits for.

1. **P before U.** Every path that takes both P and U takes P first. Deletion, county change and
   licence submit take U but never P. So no transaction holds U while it waits for P.
2. **T is last and single.** Only begin takes T, after P and U, and it takes one T. After T it only
   inserts its own row. Nobody holding T waits on another person's P or U, so T is a leaf.
3. **R never leads back.** Settle holds only P and waits only on another settle's unique-index
   entry, and that settle holds only its own P and does not wait on the first. Deletion's trigger
   updates take R after U; settle never takes U, so it never waits on a deletion.
4. **Different people.** Two people's P and U are distinct locks. They meet only at T, which is
   rule 2, and at the identity index, which is rule 3.

## Evidence

- The "lock order" tests in `tests/integration/va-confirmation.test.ts` force each pair (attempt
  and rename, attempt and deletion, two accounts on one tenant) into both orders, holding one
  side's locks while the other queues.
- The stress test runs 12 rounds of concurrent attempts and renames across two tenants on a
  24-connection pool with random jitter. It fails on any `40P01` (deadlock_detected) seen by a
  client, and on any rise in `pg_stat_database.deadlocks` for the test database. That counter is
  read after the pool's backends have exited, because a backend reports its count at exit.
- Proof the check can fail: with `changeProfileField` changed to take U before P (the rename's
  `before` hook moved after its `FOR UPDATE`), the stress test saw 91 `40P01` errors, and
  `pg_stat_database.deadlocks` rose by 91 (177 to 268). Restoring the order makes it pass.
