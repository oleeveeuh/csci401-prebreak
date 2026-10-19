# Integration and PB-019 through PB-021 handoff

Prepared October 14, 2026. Local implementation and reviewable commits are ready.
Current full GitHub Actions verification remains outstanding. No GitHub fetch,
push, remote PR creation or merge was performed. No paid model/API calls, live
property research, teammate messages or shared-deliverable edits occurred.

## Branches and dependencies

| Branch                               | Tip                         | Base                | Review scope                                                                                                |
| ------------------------------------ | --------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------- |
| `main`                               | `7c2f539`                   | unchanged           | Original local baseline                                                                                     |
| `integration/post-d3-foundation`     | `169cac0`                   | `main` at `7c2f539` | PB-009/010/011 + existing fixes + shared artifact boundary; PB-014 retained                                 |
| `feat/pb-019-research-result-export` | `c8d4bdb`                   | `169cac0`           | Pure result builder and immutable export/save/read                                                          |
| `feat/pb-020-document-extraction`    | `2a2f185`                   | `169cac0`           | PDF/text extraction; initial commit `62e725a`, compatibility follow-up `2a2f185`                            |
| `feat/pb-021-evidence-store`         | `b018a7d`                   | `169cac0`           | Evidence persistence and explicit public-output preparation                                                 |
| `integration/pb019-021-review`       | Includes feature tips above | `169cac0`           | Extra local combined review branch; demo commit `5b81102`, final feature merge `7498554`, then this handoff |

All three features are siblings. They use shared schemas and artifact storage;
none secretly imports another feature. The combined branch connects their public
APIs to verify the handoff and is the current checkout. The existing detached
`pb003-d3-review` worktree and all prior branch histories were preserved. Merges
preserved teammate ancestry; there were no textual conflicts to resolve.

Source tips and contracts are documented in [the integration report](post-d3-integration.md).
The sponsor's original catalog and repository copy have identical SHA-256
`f0d7fca6cc422c6b384851a0c6ba07bad6fdfab6604ff8b850675b310d963ded`:
139 valid fields, with each request selecting only its own subset.

## What is implemented

- [PB-019 API and policy](research-result-export.md): builds current ResearchOutput
  from prepared findings and PB-011 coverage; checks selected scope, task, catalog,
  statuses and citations. Preserves conflict candidates and explicit limitations.
  Saves immutable hash-addressed snapshots; historical reads use saved coverage.
- [PB-020 API and policy](document-extraction.md): reuses PB-009 reads, verifies
  exact original hashes, extracts PDF and strict UTF-8 text/Markdown/CSV/JSON,
  records page/line provenance and explicit failure/empty/OCR-needed outcomes.
  Derived artifacts never replace intake or originals. Current Mozilla PDF.js
  6.4.299 is pinned; no OCR or Office/CAD extraction is claimed.
- [PB-021 API and policy](evidence-store.md): immutable task-scoped transactions,
  stable identities, duplicate/collision handling, cross-reference checks, retry
  safety and conflict retention. Requires explicit public metadata and typed
  values to prepare findings. Preserves internal authority level/classification
  separately. Does not promote proposals to verified facts or implement PB-018.

Prebreak still owns the application, task queue, final dossier and publication.
The legacy Workspace Lead is not migrated here. Q2 non-text encodings, Q3 controls /
authority searches / authority-level placement and Q7 prior-findings handling
remain provisional. A nonempty sponsor prior-findings example is still missing.

## Checks actually run

All executable tests and demos ran inside the Windows workspace sandbox with
Node 24.14.1. The only escalated command installed the pinned PDF.js dependency
using pnpm 11.7.0 with install scripts disabled; it did not execute tests.
The existing dependency lockfile pins were preserved.

| Scope                                           | Passed | Failed | Existing Windows skips | Evidence                                                    |
| ----------------------------------------------- | -----: | -----: | ---------------------: | ----------------------------------------------------------- |
| Merged teammate foundation before shared helper |    417 |     10 |                      3 | 21 files; `tmp/integration-native-tests.log`                |
| Shared storage helper                           |      3 |      0 |                      0 | `tests/workspace/task-artifacts.test.ts`                    |
| PB-019 feature branch                           |    439 |     10 |                      3 | 23 files; `tmp/pb019-suite.log`; 19 new focused tests       |
| PB-020 final feature branch                     |    435 |     10 |                      3 | 23 files; `tmp/pb020-final-suite.log`; 15 new focused tests |
| PB-021 before last positive conversion test     |    446 |     10 |                      3 | 23 files; `tmp/pb021-suite.log`; final focused rerun 27/27  |
| Final combined review                           |    481 |     10 |                      3 | 25 files / 494 tests; `tmp/combined-final-suite.log`        |

Every full-suite failure was in the existing real/stand-in harness subprocess
tests, blocked by `EPERM`. No legitimate test was removed or weakened. Three
preexisting platform skips were retained. Native Vitest config loading and thread
workers run the same test suite while avoiding Vite's subprocess-based config
loader; standard startup was separately attempted and blocked by EPERM.

Final combined formatting, ESLint, TypeScript typecheck and build passed. All
four individual fixture demonstrations and the combined handoff passed. A
standalone invocation of the built harness `runVerification` core reported Node
version and harness pin passing, with headless boot, sandbox restriction and SDK
startup blocked by EPERM (`tmp/harness-built-report.log`). This is not a full
harness pass. The existing GitHub Actions Ubuntu 24.04 VM with Node 22.19.0 and
pnpm 11.7.0 is the process-capable sandbox for the outstanding checks. Historical
PR #12 results are not reused as evidence.

## Reproduce the demonstrations

Use a sandbox, never an unrestricted host terminal for tests. In this task the
commands below used the tool's default Windows workspace sandbox. With pnpm on
PATH, the package scripts are equivalent; otherwise the installed CLI entrypoints
below work after dependencies have been installed. After switching a branch,
build it before invoking its demo.

```powershell
node node_modules/typescript/bin/tsc -p tsconfig.build.json
node scripts/demo-foundation.mjs
node scripts/demo-research-result.mjs
node scripts/demo-document-extraction.mjs
node scripts/demo-evidence-store.mjs
node scripts/demo-integrated-artifacts.mjs
node node_modules/vitest/vitest.mjs run --configLoader=native --pool=threads --maxWorkers=1
```

All five scripts exist together on the review branch; each feature branch has
its own demo plus the foundation demo. Every demo reserves a fresh directory
under `tmp`, prints its artifact paths and never deletes an earlier demonstration.

- Foundation: nine PB-010 JSON files plus coverage; five pending fields and the
  absent example PDF explicitly missing.
- Result: four attempted, one remaining, both zoning candidates retained; one
  `output/research-result-<hash>.json` envelope with the public result inside.
- Extraction: synthetic PDF page 1 and two Markdown lines, original-byte hashes;
  one `research/extractions/extraction-<hash>.json` artifact.
- Evidence: two evidence items, one conflict, identical retry true; one immutable
  transaction plus an explicit prepared patch.
- Combined: synthetic text -> hash-bound line extraction -> stored evidence ->
  explicit typed/conflicting preparation -> legal coverage transitions -> export
  -> reload. Assertions verify both R-4 and MU-2 survive and intake/original bytes
  remain unchanged. This demonstrates plumbing, not real-source verification.

The final combined demo is under `tmp/integrated-demo-YM73oZ` in this local
checkout. Scripts print full paths so future runs need not depend on that name.

## GitHub Desktop and PR sequence

1. Select repository `csci401-prebreak`. Ian may choose **Fetch origin** to inspect
   new remote changes; the latest local refs were not treated as a live PR/CI check.
   If main advanced, review and integrate those changes on the integration branch
   before publishing; do not reset histories or overwrite teammate work.
2. Select `integration/post-d3-foundation`, **Publish branch** (or **Push origin**).
   Create a PR with base `main`, compare `integration/post-d3-foundation`.
3. Publish each feature branch. While foundation is unmerged, use base
   `integration/post-d3-foundation` and compare the corresponding feature branch.
   After foundation merges, retarget those PRs to `main` and inspect their diffs.
   Each should show only its feature changes.
4. Let the current Actions run finish. Require format/lint/typecheck/test/build
   and harness verification before remote merge. All remote actions remain Ian's.
5. `integration/pb019-021-review` is optional for combined review and the end-to-end
   demo. Publishing it runs the same CI against all features. It is not a required
   base for the three independent feature PRs. Do not create a competing main PR
   for it unless the team deliberately chooses an aggregate review instead.

Proposed PR titles/bodies are ready in the four linked feature/integration docs.
Exact feature commit subjects:

```text
feat: establish shared task artifact boundary and record integration checks
feat(pb-019): assemble and persist validated research results
feat(pb-020): extract bounded document text with byte provenance
fix(pb-020): preserve manifest limits and verify extraction caps
feat(pb-021): persist proposed evidence and require explicit export mappings
```

## Trello and contribution record

Created and updated [PB-019](https://trello.com/c/TWn7QfXg),
[PB-020](https://trello.com/c/XBp7Pdiw), and [PB-021](https://trello.com/c/DEr14zTU)
in Ian's list. Read back each checklist: implementation, sandbox fixture checks,
and documentation/demo are checked (3/4). Push/current Actions review remains
unchecked; the cards remain open. Descriptions include branch tips and actual
results. No teammate cards were taken over or comments/messages sent.

Separate contribution entries, with hours left for Ian:

- Integration: reconciled later teammate workspace/coverage work and safety fixes,
  preserving history; established shared derived-artifact storage and checked the
  combined foundation. Distinct from Report 5's earlier PB-003 integration.
- Feature coding: implemented result export, document extraction/provenance and
  evidence persistence/conversion on independent branches.
- Verification/demonstrations: added 61 feature tests plus 3 shared-helper tests,
  exercised synthetic success/failure fixtures, and verified the combined artifact
  handoff without live research or paid API calls.

Mentor explanation: the engine can now extract traceable document text, retain
research evidence without losing disagreements, and package only completed
answers while making unresolved work visible. It still needs current CI for the
process-based harness checks and future research/verification/resume services.

Known limits: controlled local filesystem and serialized orchestration are
required; no hostile concurrent directory-swap defense, distributed locking,
automatic stale-lock cleanup or power-loss guarantee. PDF V8 heap limits do not
fully bound native/image buffers. The initial extraction subset and explicit
conversion API are phased engine contributions, not the entire old specification.
