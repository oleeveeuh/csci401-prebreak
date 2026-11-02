# PB-019: research result export

Branch `feat/pb-019-research-result-export`, base `integration/post-d3-foundation`
at `169cac0`. No dependency on either new sibling feature. Uses PB-004 findings
and output validation, PB-005 catalog, PB-010 workspace, and PB-011 coverage.

## API

`src/output/research-result.ts` exports:

- `buildResearchResult(request, coverage, prepared)`: pure deterministic builder.
  `prepared` is `{ taskId, summary, dossierPatches, supportingPaths? }`; patches
  use existing `DossierPatch` and sources use `OutputSource`. The summary is
  supplied, never generated. Inputs are parsed into independent objects.
- `saveResearchResult(workspacePath, prepared)`: reads saved intake and current
  coverage, validates and saves; returns `{ path, relativePath, output }`.
- `readResearchResult(workspacePath, taskId, relativePath)`: validates an explicit
  historical snapshot and returns its public `ResearchOutput`.

Only selected fields may appear. Coverage must match request order, task,
catalog identity/version and field metadata. Each completed record has exactly
one finding with the same status; every other record remains in remaining scope.
The existing output validator checks typed values and citations. Additional
checks reject duplicate patch IDs, inconsistent global source IDs, missing
conflict citations and candidates hidden under a non-conflicting status.
Conflicting values, limitations, source locators and provisional metadata remain
intact. No source truth, review approval or legal conclusion is established.

The builder is deterministic for identical ordered inputs. Array order is
preserved (including candidates); equivalent object key orders produce identical
saved bytes. Value encodings, `controls`, and `authoritySearches` are finalized
by [ADR 0001](adr/0001-output-contract.md): `controls` is always an empty
array, `authoritySearches` entries are typed, and the provisional PB-004
encodings are no longer writable. PB-011 Q7 (prior findings on a resumed run)
remains open. Prior input findings do not automatically complete coverage.

## Storage

Internal file: `output/research-result-<sha256>.json`, an envelope containing
task ID, normalized request hash, coverage snapshot and public `output`. New
saves write `formatVersion: research-result-2`, validated under the finalized
finalized output rules. The reader accepts `research-result-1` — the provisional
PB-019 envelope — and validates its output under the exact rules it was
written with, so prior immutable snapshots stay readable without
reinterpretation; it fails closed on any other version. Legacy snapshots are
never rewritten or upgraded. The wire response is the `output` member, with
the same five public properties (`summary`, `dossierPatches`,
`attemptedFieldIds`, `remainingFieldIds`, `supportingPaths`). This envelope is
a team storage choice, not a
new sponsor contract (the stakeholder's external version stays 1). Saving
never writes input, plan or coverage files.

Shared [artifact publication](post-d3-integration.md#shared-artifact-boundary)
provides exclusive flushed publication and identical retries. Each changed
result gets a different filename. Read verifies the filename hash, task/request
binding and partition against its historical coverage, not today's coverage.
Supporting paths must be safe relative paths to readable workspace files at
save/read time; they are not embedded or independently authenticated by this API.
Callers should reference immutable evidence/extraction artifacts. The 16 MiB
artifact bound applies. Callers serialize coverage updates and export; no
transaction spanning a concurrent coverage writer is promised. No latest pointer,
automatic publication, pruning or overwrite of prior results is implemented.

## Verification and demonstration

Run only in an OS sandbox (the local tool sandbox or GitHub Actions VM):

```powershell
node node_modules/typescript/bin/tsc -p tsconfig.build.json
node scripts/demo-research-result.mjs
node node_modules/vitest/vitest.mjs run tests/output --configLoader=native --pool=threads --maxWorkers=1
```

The demo creates a fresh `tmp/result-demo-*` directory and a PB-010 workspace
with coverage and one immutable output snapshot. Expected: four attempted fields,
water capacity remaining, both R-4 and MU-2 candidates and their fictional
citations retained. It uses PB-006's fictional/synthetic JSON; no source was
visited and no absent sponsor PDF was manufactured.

Local Windows workspace sandbox, Node 24.14.1: 19 focused tests passed, covering
complete, partial, conflict and empty progress, invalid combinations, deterministic
bytes, safe save/read, repeat saves and tamper detection. Typecheck, lint, format
and build pass. Full branch suite: 439 passed, 10 harness subprocess failures,
3 existing Windows skips across 23 files. These remain a CI obligation; see the integration report. No test was
run outside isolation.

## Review handoff

In GitHub Desktop publish the integration branch first, then select and publish
this feature. PR base `integration/post-d3-foundation`, compare
`feat/pb-019-research-result-export`. Once integration is merged, retarget to
`main` after checking the diff. Do not merge these branches into local main now.

Proposed title: **PB-019: build and persist requested-field research results**.
Proposed body: Adds a pure engine-result builder and immutable workspace exports.
Validates task, requested scope, coverage and citations while retaining conflicts
and limitations. Adds 19 passing sandbox fixture tests and a save/read demo.
This does not verify research claims or assemble Prebreak's final dossier.
Require the current process-capable CI run before remote merge.

Contribution log: implemented result assembly and persistence; separately tested
fixture compatibility and demonstrated save/reload. Mentor explanation: the
engine can package completed answers honestly, keeping unresolved work and
disagreements visible. Hours remain for Ian to estimate.
