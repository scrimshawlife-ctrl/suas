# FABLE_HANDOFF.md — SUAS implementation handoff

## Canonical release

Build against `scrimshawlife-ctrl/SUAS-specs` release **v0.22.0**.

- Specs merge pin: `73bc96ef86302d316177c24b6e41c9c6c0d5d48f` (`src/release/pins.ts`)
- Manifest: `RELEASE_MANIFEST-0.22.0.md`
- Decision ledger: `RELEASE_DECISIONS-0.22.0.md` (Round 23 R23.1–R23.11, D-107); inherited `RELEASE_DECISIONS-0.21.0.md` (Round 22 R22.17, D-106), `RELEASE_DECISIONS-0.20.0.md` (Round 22 R22.16, D-105), `RELEASE_DECISIONS-0.19.0.md` (Round 22 R22.15, D-104), `RELEASE_DECISIONS-0.18.0.md` (Round 22 F4, D-100 to D-103), `RELEASE_DECISIONS-0.17.0.md` (Round 22 F3, D-098 and D-099), `RELEASE_DECISIONS-0.16.0.md` (Round 22 F2, D-095 to D-097), `RELEASE_DECISIONS-0.15.0.md` (Round 22 F1, D-090 to D-094), `RELEASE_DECISIONS-0.14.0.md` (Round 21, D-075 to D-089), `RELEASE_DECISIONS-0.13.0.md` (Round 20, D-074), `RELEASE_DECISIONS-0.12.0.md` (Round 19, D-067 to D-073), `RELEASE_DECISIONS-0.11.0.md` (Rounds 16–18, D-064 to D-066); `RELEASE_DECISIONS-0.10.0.md` (Rounds 9–11, no new decision IDs); `RELEASE_DECISIONS-0.9.0.md` (D-055 to D-063); `RELEASE_DECISIONS-0.8.0.md` (D-050 to D-054); `RELEASE_DECISIONS-0.7.0.md` (D-038, with the D-037 record); `RELEASE_DECISIONS-0.6.0.md` (D-004); `RELEASE_DECISIONS-0.5.0.md` / `0.4.0.md` (D-035); `RELEASE_DECISIONS-0.3.0.md` (D-033); `RELEASE_DECISIONS-0.2.0.md` (D-011); `RELEASE_DECISIONS-0.1.5.md` (D-012); `RELEASE_DECISIONS-0.1.3.md` (D-018); `RELEASE_DECISIONS-0.1.2.md` (D-017); `RELEASE_DECISIONS-0.1.0.md` otherwise.
- Current stage: SPEC-018 (blocked); SPEC-017 evidence recorded against pin `0.6.0`
- Production/pilot readiness: `NOT_READY`
- Pin audit: [docs/PIN_INVENTORY.md](docs/PIN_INVENTORY.md)

## Read order

1. This file.
2. `CONTEXT.md` in this repo.
3. `AGENTS.md`.
4. `SPEC017_PLAN.md` and `SPEC017_NEXT.md`.
5. In `SUAS-specs`: `HANDOFF.md`.
6. `ENVIRONMENT.md`.
7. `RELEASE_MANIFEST-0.22.0.md`.
8. `STATUS.md`, `PRODUCT.md`, `GLOSSARY.md`.
9. `ARCHITECTURE.md`, `DOMAIN_MODEL.md`, `DATA_MODEL.md`, `API.md`, `APIS.md`, `TESTING.md`.
10. Domain files for the slice you are implementing.

## This repository

Fastify JSON API `/api/v0` (`src/`), React web app (`web/`) and AWS CDK infrastructure (`infra/`, synthesized offline, nothing deployed). The Cloudflare Worker and its Neon staging database are retired (R11.6); STAGING deploys are run by hand with CDK. Layout and local setup: [README.md](README.md).

## First task

Slices 1–12 are already recorded. Do not restart at Slice 1. Follow [SPEC017_NEXT.md](SPEC017_NEXT.md).

## Hard constraints

- `SUAS-specs` is canonical; code does not redefine it.
- If a product/domain rule is missing, return it to specs instead of guessing.
- LOCAL/TEST/STAGING cannot use production data or real support effects.
- Production operation is blocked until SPEC-018.
- Real email/SMS/auth/service-provider vendors are not authorized by the current release except D-004 Resend as the EMAIL adapter; LOCAL/TEST stay sink/fake. Use disabled/fake/sink/manual seams for everything still open.
- D-011 released `qv-001` + `sv-001` as implementation-authoritative scoring. TEST/CI stay on `SUAS_SUPPORT_SIGNAL_MODE=fixture`. That mode is never production authority. APPLY_EFFECTIVE_SIGNAL transcribes SAFETY.md §3.2 (RED opens/updates a case; non-RED is a no-op; CLOSED is not REOPEN). Real provider adapters stay out of this packet. D-012 approved safety copy is gated by `SUAS_SAFETY_COPY_MODE` (`approved` renders it; TEST/CI stay on `placeholder_test_only`).
- No automated emergency dispatch, diagnosis, suicide prediction, or safety-critical generative AI.
- No provider SDK types/statuses in domain modules.
- Preserve MVP visual/interaction identity when the UI residual is touched.
- D-037 does not add implementation tasks.

## Every PR must include

- released spec citations;
- changed-file → spec-section mapping;
- tests/evidence for affected invariants;
- env/config changes and `.env.example` updates;
- migration notes for schema changes;
- idempotency/failure behavior where relevant;
- security/privacy impact;
- explicit unavailable-feature boundaries;
- unresolved semantic gaps returned to specs.

## Version identities

Keep these separate:

- spec stack: `0.22.0`;
- application version: implementation-owned;
- API version: `/api/v0`;
- event schema: `0.1.0` until revised;
- DB migration/schema version: explicit implementation mechanism;
- runtime content versions: questionnaire/signal/templates/etc.

A build should expose app version/commit, spec version, release manifest, environment class, and schema/migration version.

## Definition of successful handoff

You should be able to begin the current residual without asking what is canonical, what can contact real systems, which environment classes exist, how versions are identified, or which production surfaces are still disabled.
