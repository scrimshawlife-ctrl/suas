# IMPLEMENTATION_BOOTSTRAP.md — Released v0.22.0 handoff

**Status:** `ACTIVE`  
**Released specification:** `0.22.0`  
**Implementation authority:** `RELEASED_FOR_IMPLEMENTATION`  
**Current stage:** `SPEC-018` (blocked). SPEC-017 evidence recorded against pin `0.6.0`.

## Canonical source

- Specs release merge pin: `73bc96ef86302d316177c24b6e41c9c6c0d5d48f` (`src/release/pins.ts`)
- Release manifest: `RELEASE_MANIFEST-0.22.0.md`
- Release decision ledger: `RELEASE_DECISIONS-0.22.0.md` (Round 23 R23.1–R23.11, D-107); inherited `RELEASE_DECISIONS-0.21.0.md` (Round 22 R22.17, D-106), `RELEASE_DECISIONS-0.20.0.md` (Round 22 R22.16, D-105), `RELEASE_DECISIONS-0.19.0.md` (Round 22 R22.15, D-104), `RELEASE_DECISIONS-0.18.0.md` (Round 22 F4, D-100 to D-103), `RELEASE_DECISIONS-0.17.0.md` (Round 22 F3, D-098 and D-099), `RELEASE_DECISIONS-0.16.0.md` (Round 22 F2, D-095 to D-097), `RELEASE_DECISIONS-0.15.0.md` (Round 22 F1, D-090 to D-094), `RELEASE_DECISIONS-0.14.0.md` (Round 21, D-075 to D-089), `RELEASE_DECISIONS-0.13.0.md` (Round 20, D-074), `RELEASE_DECISIONS-0.12.0.md` (Round 19, D-067 to D-073), `RELEASE_DECISIONS-0.11.0.md` (Rounds 16–18, D-064 to D-066); `RELEASE_DECISIONS-0.10.0.md` (Rounds 9–11, no new decision IDs); `RELEASE_DECISIONS-0.9.0.md` (D-055 to D-063); `RELEASE_DECISIONS-0.8.0.md` (D-050 to D-054); `RELEASE_DECISIONS-0.7.0.md` (D-038, with the D-037 record); `RELEASE_DECISIONS-0.6.0.md` (D-004); `RELEASE_DECISIONS-0.5.0.md` / `0.4.0.md` (D-035); `RELEASE_DECISIONS-0.3.0.md` (D-033); `RELEASE_DECISIONS-0.2.0.md` (D-011); `RELEASE_DECISIONS-0.1.5.md` (D-012); `RELEASE_DECISIONS-0.1.3.md` (D-018); `RELEASE_DECISIONS-0.1.2.md` (D-017); `RELEASE_DECISIONS-0.1.0.md` otherwise
- Handoff: `HANDOFF.md` in `SUAS-specs`; current residual: `SPEC017_NEXT.md`
- Environment contract: `ENVIRONMENT.md`
- Pin audit: [docs/PIN_INVENTORY.md](docs/PIN_INVENTORY.md)

## Implementation sequence

1. Read `FABLE_HANDOFF.md`, `CONTEXT.md`, AGENTS, `SPEC017_PLAN.md`, and `SPEC017_NEXT.md` here.
2. Read the released `0.22.0` manifest, HANDOFF, ENVIRONMENT, STATUS, PRODUCT, GLOSSARY in specs.
3. Create a change map from every implementation package/file to released spec sections.
4. Read `SPEC017_NEXT.md` and specs `REMAINING.md`. SPEC-017 evidence is recorded; do not restart at Foundation. Do not invent SPEC-018 product.
5. Keep typed configuration/startup validation, build provenance, and schema/migration/test harness intact.
6. Keep persistent idempotency/replay-safe events intact before externally consequential flows.
7. Implement Manual/Fake provider and notification seams before any newly authorized real provider integration.
8. Continuously run conformance tests and return semantic gaps to `SUAS-specs`.

## Hard boundaries

Do not make operational through code/config defaults:

- production infrastructure or real external effects;
- real veteran data/live pilot;
- production Support Signal compute (`sv-001` is implementation-authoritative; env stays `disabled|fixture`);
- official safety/crisis copy as the TEST/CI default;
- real external transportation/shelter/food/peer providers beyond adapter-local D-017/D-018 paths that still fail closed until SPEC-018;
- production workload/SLO/RTO/RPO values;
- legal/compliance claims;
- sensitive aggregate reporting.

LOCAL/TEST/STAGING are synthetic-only and real-external-effect forbidden under `ENVIRONMENT.md`.

## Definition of SPEC-017 start

Implementation stays on the pinned `0.22.0` stack. SPEC-017 evidence is recorded and does not authorize production; SPEC-018 remains the blocked go/no-go stage.
