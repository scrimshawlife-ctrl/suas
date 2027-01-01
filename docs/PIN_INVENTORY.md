# PIN_INVENTORY.md — SPEC-017 pin audit 2026-09-17 (re-pinned to 0.7.0 on 2026-11-02, to 0.9.0 on 2026-11-09 to 0.10.0 on 2026-11-14, to 0.11.0 on 2026-12-01 to 0.12.0 on 2026-12-14, to 0.13.0 on 2026-12-14, to 0.14.0 on 2026-12-16, to 0.15.0 on 2026-12-19, to 0.16.0 on 2026-12-19, to 0.17.0 on 2026-12-19, to 0.18.0 on 2026-12-19, to 0.19.0 on 2026-12-20, to 0.20.0 on 2026-12-21, to 0.21.0 on 2026-12-22 and to 0.22.0 on 2026-12-31)

Live runtime pin from `src/release/pins.ts`:

| Identity               | Value                                      |
| ---------------------- | ------------------------------------------ |
| `SPEC_VERSION`         | `0.22.0`                                   |
| `RELEASE_MANIFEST`     | `RELEASE_MANIFEST-0.22.0.md`               |
| `SPECS_COMMIT`         | `73bc96ef86302d316177c24b6e41c9c6c0d5d48f` |
| `API_VERSION`          | `v0`                                       |
| `EVENT_SCHEMA_VERSION` | `0.1.0`                                    |

`.env.example`, CI `verify`, `wrangler.jsonc` vars, `worker-deploy.yml`, and the staging workflows all carry the same two values. `tests/unit/deploy-pins.test.ts` fails `npm run verify` if any of them differs from `src/release/pins.ts`, because the Worker fails startup when `SUAS_SPEC_VERSION` differs from the build pin.

## Living docs repaired the same day

These no longer advertise `0.2.0` as the current pin:

`AGENTS.md`, `README.md` start-here, `FABLE_HANDOFF.md`, `CONTEXT.md`, `IMPLEMENTATION_BOOTSTRAP.md`, `SPEC017_PLAN.md`, `SPEC017_NEXT.md`, `docs/readiness/env-config-matrix.md`, `docs/runbooks/deployment-rollback.md`, `docs/readiness/spec-runtime-consistency-audit.md`, `src/release/pins.ts` comments.

`suas-specs` STATUS “Next stage” no longer says pin `0.4.0`.

## Living docs re-pinned to 0.22.0 on 2026-12-31

The same pin lines as the 0.21.0 re-pin below. `SPECS_COMMIT` is the suas-specs #161 squash-merge commit that carries tag `v0.22.0` (Round 23 R23.1 to R23.11, D-107: security and UI hardening, a breaking MINOR). This re-pin changes the pin and its mirrors only; the Round 23 code follows in its own PRs. Readiness is unchanged.

## Living docs re-pinned to 0.21.0 on 2026-12-22

The same pin lines as the 0.20.0 re-pin below. `SPECS_COMMIT` is the suas-specs #157 squash-merge commit that carries tag `v0.21.0` (R22.17, D-106: the needed-by reader). This re-pin changes the pin and its mirrors only; the reader follows in its own PRs. Readiness is unchanged.

## Living docs re-pinned to 0.20.0 on 2026-12-21

The same pin lines as the 0.19.0 re-pin below. `SPECS_COMMIT` is the suas-specs #154 squash-merge commit that carries tag `v0.20.0` (R22.16, D-105: the F1 live evidence counts). This re-pin changes the pin and its mirrors only; the operator action `evidence-needed-by-counts` follows in its own PR. Readiness is unchanged.

## Living docs re-pinned to 0.19.0 on 2026-12-20

The same pin lines as the 0.18.0 re-pin below. `SPECS_COMMIT` is the suas-specs #149 squash-merge commit that carries tag `v0.19.0` (R22.15, D-104: the F4 implementation amendments). The F4 runtime on `main` already behaves as R22.15 says, so this re-pin changes the pin and its mirrors only. Citations that name the release a feature came from ("released in 0.18.0") are history and stay as written. Readiness is unchanged.

## Living docs re-pinned to 0.18.0 on 2026-12-19

The same pin lines as the 0.17.0 re-pin below. `SPECS_COMMIT` is the suas-specs #148 squash-merge commit that carries tag `v0.18.0` (Round 22 F4, D-100 to D-103: report and block). This re-pin changes the pin and its mirrors only; the F4 runtime follows in its own PRs. Citations that name the release a feature came from ("released in 0.17.0") are history and stay as written. Readiness is unchanged: `NOT_READY`, SPEC-018 `KEEP_BLOCKED` for PRODUCTION.

## Living docs re-pinned to 0.17.0 on 2026-12-19

The same pin lines as the 0.16.0 re-pin below. `SPECS_COMMIT` is the suas-specs #147 squash-merge commit that carries tag `v0.17.0` (Round 22 F3, D-098 and D-099: the outcome check). This re-pin changes the pin and its mirrors only; the F3 runtime is in suas #433 and the web PR that follows. Citations that name the release a feature came from ("released in 0.16.0") are history and stay as written. Readiness is unchanged: `NOT_READY`, SPEC-018 `KEEP_BLOCKED` for PRODUCTION.

## Living docs re-pinned to 0.16.0 on 2026-12-19

The same pin lines as the 0.15.0 re-pin below. `SPECS_COMMIT` is the suas-specs #146 squash-merge commit that carries tag `v0.16.0` (Round 22 F2, D-095 to D-097: helper preferences). This re-pin changes the pin and its mirrors only; the F2 runtime is in suas #428 and the web PR that follows. Citations that name the release a feature came from ("released in 0.15.0") are history and stay as written. Readiness is unchanged: `NOT_READY`, SPEC-018 `KEEP_BLOCKED` for PRODUCTION.

## Living docs re-pinned to 0.15.0 on 2026-12-19

The same pin lines as the 0.14.0 re-pin below. `SPECS_COMMIT` is the suas-specs #145 squash-merge commit that carries tag `v0.15.0` (Round 22 F1, D-090 to D-094: needed-by time; it also releases the suas-specs #142 wording for suas #419). This re-pin changes the pin and its mirrors only; the Round 22 F1 runtime follows in its own PRs. Citations that name the release a feature came from ("released in 0.14.0") are history and stay as written. Readiness is unchanged: `NOT_READY`, SPEC-018 `KEEP_BLOCKED` for PRODUCTION.

## Living docs re-pinned to 0.14.0 on 2026-12-16

The same pin lines as the 0.13.0 re-pin below. `SPECS_COMMIT` is the suas-specs #140 squash-merge commit that carries tag `v0.14.0` (Round 21, D-075 to D-089: STAGING early access). This re-pin changes the pin and its mirrors only; the Round 21 runtime is in suas #403–#416, which merge after it. Citations that name the release a feature came from ("released in 0.13.0") are history and stay as written. Readiness is unchanged: `NOT_READY`, SPEC-018 `KEEP_BLOCKED` for PRODUCTION.

## Living docs re-pinned to 0.13.0 on 2026-12-14

The same pin lines as the 0.12.0 re-pin below. `SPECS_COMMIT` is the suas-specs #134 merge commit that carries tag `v0.13.0` (Round 20, D-074: the public demo banner is retired; suas #393). Citations that name the release a feature came from ("released in 0.12.0", "released in 0.11.0") are history and stay as written.

## Living docs re-pinned to 0.12.0 on 2026-12-14

The same pin lines as the 0.11.0 re-pin below. `SPECS_COMMIT` is the suas-specs #132 merge commit that carries tag `v0.12.0`. Citations that name the release a feature came from ("released in 0.11.0") are history and stay as written. Round 19 source comments and CHANGELOG entries that still call R19.x a proposal are not changed by this re-pin.

## Living docs re-pinned to 0.11.0 on 2026-12-01

The same pin lines as the 0.10.0 re-pin below. `SPECS_COMMIT` is the suas-specs #124 merge commit that carries tag `v0.11.0`. Citations that name the release a feature came from ("released in 0.10.0") and the vendored VA projection approval (0.10.0) are history and stay as written.

## Living docs re-pinned to 0.10.0 on 2026-11-14

The same pin lines as the 0.9.0 re-pin below. `SPECS_COMMIT` is the suas-specs #95 squash-merge commit that carries tag `v0.10.0`. `wrangler.jsonc` and the Worker and staging workflows were retired (R11.6), so `.env.example`, CI `verify`, `web/e2e/config.ts` and the test environment are the remaining carriers.

## Living docs re-pinned to 0.9.0 on 2026-11-09

The same pin lines as the 0.7.0 re-pin below, plus `docs/PIN_INVENTORY.md` itself. `SPECS_COMMIT` is the suas-specs #71 squash-merge commit that carries tag `v0.9.0`. The `0.8.0` release (tag `v0.8.0`) was never pinned on its own.

## Living docs re-pinned to 0.7.0 on 2026-11-02

`AGENTS.md`, `README.md` start-here, `CONTEXT.md`, `FABLE_HANDOFF.md`, `IMPLEMENTATION_BOOTSTRAP.md`, `SPEC017_PLAN.md` and `SPEC017_NEXT.md` (pin lines only), `docs/readiness/env-config-matrix.md`, `docs/readiness/spec-runtime-consistency-audit.md`, `docs/runbooks/deployment-rollback.md`, `docs/slices/WORKER_RUNTIME.md` (living pin note), `package.json` description. The application version line now separates tag `v0.2.0` (implements `0.6.0`) from `main` (pins `0.7.0`, unreleased).

## Still historical — leave `0.2.0` on the page

Slice records that landed under D-011, `docs/SPEC017_COMPLETION_AUDIT.md`, Wave B citations, `sv-001.ts` citations of `RELEASE_DECISIONS-0.2.0.md`.

## Also refreshed 2026-09-17

- `docs/legal/privacy-notice.md` authority line → stack `0.6.0` (dated legal draft; not re-pinned, since the `0.7.0` manifest lists no privacy artifact)
- `docs/readiness/gate-matrix.md` stack line → `0.6.0` (evidence assessed at `0.6.0`)
- Join / chat / metrics pages exist; they do not invent product
- `POST /api/v0/cases` is registered
