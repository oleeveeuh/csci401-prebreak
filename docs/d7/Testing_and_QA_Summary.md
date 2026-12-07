# Prebreak — Testing and QA Summary (Deliverable 7)

CSCI 401, Fall 2026, Team 2 "Prebreak".

## 1. Overview

Prebreak is tested at three levels. Most of the work is in automated unit
and integration tests, written with Vitest. They run on saved fixtures and
scripted fake model runtimes, so they make no network calls and no paid model
requests. Continuous integration on GitHub Actions runs these tests on every
push and pull request, together with typecheck, lint, format, build, and a
check of the installed harness. Above that, the whole pipeline was run end to
end on a real property (the Sanger case) and scored against a professional
consultant's report, and on December 6 the Lead command made its first paid
runs on the same property (section 3.5). Last, the team did a full code
review of the codebase.
Each finding was reproduced, fixed in its own pull request (#114 to #130), and
for most of them checked with mutation tests, where we deliberately break the
fixed rule and confirm a test fails.

## 2. What was tested

There are 140 test files (`find tests -name '*.test.ts' | wc -l`). They are
grouped by the part of the system they cover. `tests/fixtures/` holds saved
inputs (request bundles, catalogs, sample packets) and `tests/helpers/` holds
shared test code (fixture builders, a loopback HTTP server, a paged-PDF
builder, environment helpers). Neither directory contains test files itself.

| Area (`tests/…`) | What it covers                                                                                                                                                                                                                                                                                                                                                                     | Test files |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------: |
| `orchestration/` | The research pipeline itself: the Lead agent (plan, step, loop, lock, resume, follow-up), each research stage (site and parcel, assessor, zoning, planning history, land use, physical services, case scouts, code and statute search), budgets and launch limits, field coverage, entitlement audit, verified release, diagnostics, Langfuse export, checkpoints, refused fetches |         57 |
| `schemas/`       | Data contracts validated with Zod: project input, research request and packet, findings, evidence, field catalog and coverage, run records, output, diagnostics, verification records, place identity (APN and jurisdiction matching)                                                                                                                                              |         20 |
| `harness/`       | The model runtime layer: DeepSeek Harness adapter (structured output, errors, limits, no-delegation patch), Claude adapter and tool loop, budget overspend, tool permissions and authorization, the support reviewer and audit judge, harness installation checks                                                                                                                  |         18 |
| `evaluation/`    | Evaluation runs: the Sanger bundle and saved-source resolvers, the case runner and its script, scoring a run against a reference, failure injection, review verdicts, saved-record and allowed-uses verification                                                                                                                                                                   |         11 |
| `tools/`         | Agent tools: web fetch with its address guard (including DNS rebinding), web search, PDF reading and content-type detection, workspace reads, text windows and `find`, typed writers                                                                                                                                                                                               |          9 |
| `calculations/`  | Deterministic arithmetic: units and density, acreage, floor rounding, standards normalization                                                                                                                                                                                                                                                                                      |          6 |
| `evidence/`      | The evidence store, captured sources, claim verification, whole-token value matching, finding rules, review verdicts                                                                                                                                                                                                                                                               |          6 |
| `documents/`     | Document dispatch, text extraction, OCR, text decoding (legacy encodings), use tables                                                                                                                                                                                                                                                                                              |          5 |
| `workspace/`     | The stakeholder and research workspaces and task artifacts                                                                                                                                                                                                                                                                                                                         |          4 |
| `integration/`   | Multi-stage runs: phase 3 end to end, Claude land-use and research agents with scripted model replies                                                                                                                                                                                                                                                                              |          3 |
| `output/`        | The exported research result                                                                                                                                                                                                                                                                                                                                                       |          1 |
| **Total**        |                                                                                                                                                                                                                                                                                                                                                                                    |    **140** |

## 3. How it was tested

### 3.1 Unit and integration tests

All tests use Vitest (`vitest.config.ts` includes `tests/**/*.test.ts`). They
run on saved fixtures: request bundles, captured web pages and PDFs, and
sample research packets. Tools that would fetch from the web are pointed at a
local loopback server or a test resolver, so the suite does not depend on any
outside site.

### 3.2 No paid model calls

Tests never call a real model. `vitest.config.ts` forces `DEEPSEEK_API_KEY`
and `ANTHROPIC_API_KEY` to empty strings, and CI sets `DEEPSEEK_API_KEY` empty
for the whole job. Agent behavior is tested with scripted fake runtimes: the
credential-free `MockHarnessRuntime` and fake SDK clients that return
prepared replies, usage figures, and errors. This lets tests check how the
pipeline reacts to good answers, bad answers, timeouts, refusals, and budget
limits without spending money. The only child processes are the harness
installation checks, which start the installed harness CLI locally with no
API key (see `docs/ci.md`, "Child processes").

### 3.3 Mutation checks

A passing test only matters if it would fail when the code is wrong. During
the code-review fixes we checked this directly: a script broke the fixed rule
one change at a time, the suite was run, and we confirmed a test failed. Some
results recorded in the pull requests:

| PR   | Mutations caught                                                                                         |
| ---- | -------------------------------------------------------------------------------------------------------- |
| #114 | 4 of 5. The one that survived is equivalent (the same facts already feed the field verdict another way). |
| #118 | 6 of 6 (connect check off, first address only, unpinned transport, refusal mapping, no decode, resolver) |
| #121 | 6 of 6                                                                                                   |
| #122 | Both mutations (plain floor, rounding) fail the tests                                                    |
| #124 | 3 of 3 (content recheck, conditional release, reclaim mutex)                                             |

Several other fixes (#115, #116, #117) were first reproduced with a "probe"
test that failed on the old code, then kept as a regression test.

The CI gate itself was checked the same way when it was set up (PB-007): a
deliberately failing test and a deliberate type error each failed only their
own step, and reverting them made the job pass again (`docs/ci.md`, "Gate
verification").

### 3.4 End-to-end evaluation: the Sanger case

The pipeline was run on a real property in Sanger, Fresno County, from 15
saved public sources, and the result was scored (PB-044) against a private
reference transcribed from a consultant's due-diligence report. The figures
below are from the dry run in `docs/deliverable-6.md` sections 16–18. A dry
run runs every deterministic stage and sends no model requests.

Run results (dry run on `main` at `59fa804`):

| Task              | Status    | Fields with a value | Remaining |
| ----------------- | --------- | ------------------- | --------- |
| Site (332-100-04) | completed | 10 of 22            | 12        |
| Parcel 332-080-39 | completed | 4 of 7              | 3         |
| Parcel 332-100-22 | completed | 4 of 7              | 3         |
| Parcel 332-100-23 | completed | 4 of 7              | 3         |

- Every value cites a source (10 of 10 on the site, 4 of 4 on each parcel).
- All four outputs pass the sponsor's output schema.
- No conflicts: where two sources give the APN, they agree.
- Two dry runs on the same commit gave byte-identical results and
  verification records for all four tasks.
- Run time was about one second after the first build.

Scoring against the consultant report (site task only, since the report
covers only the site parcel):

| Outcome                         | Count | Fields                                                                                                                                  |
| ------------------------------- | ----: | --------------------------------------------------------------------------------------------------------------------------------------- |
| Agree                           |     6 | `parcel.apn`, `parcel.county`, `parcel.state`, `land_use.base_zoning_code`, `land_use.base_zoning_name`, `standards.max_density`        |
| Disagree (all classed `scope`)  |     3 | `parcel.gross_acres` (78.76 computed vs a round figure), `jurisdiction.planning_agency` (naming level), `physical.flood_zone` (wording) |
| Answered by the report, not run |    11 | Ownership, controlling entity, sphere of influence, General Plan designation, overlays, and the other `standards.*` fields              |

The three disagreements are differences of precision or naming, not of
substance.

Success criteria from D5 section 19.5, as checked in D6 section 18:

| Criterion                                                       | Result on the dry run                                                |
| --------------------------------------------------------------- | -------------------------------------------------------------------- |
| Every Tier 1 field has a cited value or an explicit status      | Partly: 10 site fields cited, the other 12 `remaining` with a reason |
| At least one real conflict kept, or both sources agree          | Met by agreement (APN)                                               |
| No finding cites the report or a fixture                        | Met                                                                  |
| Deterministic artifacts byte-identical on rerun                 | Met                                                                  |
| Verification verdicts shown per field, `unverifiable` explained | Met                                                                  |
| Run cost recorded within the authorized ceiling                 | Not yet measured: the paid run had not been made at D6               |

At D6 the paid live run was ready but not yet made. It is capped at about
$2.24 against a $5 ceiling (8 synthesis requests plus 12 review requests).
The cost criterion is now met by the PB-068 Lead runs (section 3.5): every
run stayed within its $5 ceiling, and the best cost $2.18.

### 3.5 Paid Lead runs (PB-068)

On December 6 the Workspace Lead (`lead:run`) researched the Sanger site
request (`examples/lead/sanger-site-no-documents/`: 22 site fields, no
documents supplied) with Claude Sonnet 5.5 and live `web_search` and
`web_fetch`, under a $5 authorization (160 requests at first, 240 from run
6). Each run was scored
with PB-075 (`scripts/score-lead-run.mjs`) against the consultant-report
reference. Fourteen full runs were made; each one exposed a different
failure, which was fixed (with a test) before the next. The fixes are on the
branch `fix/lead-reply-packet`, merged with `main`'s December 6 changes
(#134–#136), which publish a value only when verification verifies it. The
per-run table is in `docs/d7/Backlog_Known_Issues_Roadmap.md` section 3a.

| Measure                                      | Run 8 (before the merge) | Run 12 (merged) | Run 13 (merged, final) |
| -------------------------------------------- | -----------------------: | --------------: | ---------------------: |
| Fields answered (a value or a status)        |                 21 of 22 |        16 of 22 |               15 of 22 |
| Values published                             |                       14 |      9 verified |             9 verified |
| Published values agreeing with the reference |                 12 of 14 |          8 of 8 |                 8 of 8 |
| Verified and correct                         |                        7 |               8 |                      8 |
| Wrong values published                       |                        2 |               0 |                      0 |
| Launches / model requests (support reviews)  |            28 / 124 (11) |   29 / 122 (18) |          30 / 133 (18) |
| Measured cost                                |                    $2.18 |           $2.00 |                  $2.24 |

- Every value cites a source captured during the run, and the output passes
  the sponsor's schema.
- No reply in a full run after the first fix was rejected for its JSON
  format, except in run 10, where the merge dropped a reply form the Lead
  expands (fixed before run 11).
- Publishing only verified values removed the wrong answers: run 8's two
  disagreements (the planning agency named at the division level, and the
  allowed-uses list against the report's single use) are now held with the
  reviewer's reason. It also holds some correct values, such as gross acres
  and owner, whose only support is a bare map-service attribute.
- Runs 12 and 13 published the same 8 correct values, but runs 8 and 9 got
  different fields right on the same code, so a single paid run is not a
  stable measure.

### 3.6 Code review

After the main features were in, the team ran a sectioned code review of the
whole codebase. Each finding was reproduced, fixed in its own pull request
with new tests, and merged only after the full gate passed. Section 5.2 lists
them.

## 4. Tools

| Tool                   | Use                                                                                                                                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vitest                 | Unit and integration tests (`pnpm test`, `pnpm test:watch`)                                                                                                                                         |
| TypeScript (`tsc`)     | Typecheck with `tsconfig.json --noEmit`; build with `tsconfig.build.json`                                                                                                                           |
| ESLint                 | Lint (`pnpm lint`)                                                                                                                                                                                  |
| Prettier               | Format check (`pnpm format`)                                                                                                                                                                        |
| GitHub Actions         | CI workflow `.github/workflows/ci.yml`, job `CI / checks` (see `docs/ci.md`)                                                                                                                        |
| Node.js and pnpm       | Node `>=22.19.0` (`engines`); CI pins exactly 22.19.0. pnpm 11.7.0 via Corepack (`packageManager`)                                                                                                  |
| `pnpm verify:harness`  | Checks the installed DeepSeek Harness (`0.1.5-rc.2`): Node version, exact pin, the headless profile, nine required capabilities, the `workspace-write` sandbox row, and that the SDK profile starts |
| Structured diagnostics | Every run writes `diagnostics/events.jsonl` and checkpoints (`docs/diagnostics.md`)                                                                                                                 |
| Langfuse               | Optional trace export of the same events, including each model call as a generation with tokens and cost, used to inspect real runs (`docs/diagnostics.md`, `docs/team-observability-setup.md`)     |

Langfuse is a diagnostic tool for live runs, not part of the test suite. It
starts only when both Langfuse keys are set in a local `.env`, and the tests
for the exporter (`tests/orchestration/diagnostics-langfuse.test.ts`) run
without it.

## 5. Results

### 5.1 Test suite

Full run of `corepack pnpm vitest run` on branch `docs/d7-handoff` at
`0257390`, on macOS with Node 24.15.0, on 2026-12-05:

| Measure    | Result                                       |
| ---------- | -------------------------------------------- |
| Test files | 140: 139 passed, 1 failed                    |
| Tests      | 2414: 2409 passed, 1 failed, 4 skipped       |
| Duration   | 91.4 s (tests 85%, import 12%, transform 3%) |

The one failure was in `tests/harness/claude-tool-loop.test.ts`, "stops at
the deadline while a tool call hangs, instead of hanging the launch". The
test gives a launch a 25 ms deadline. Under the load of the full suite, the
first faked model turn took 31 ms, so the launch stopped before the tool
call started and reported a different error kind than the test expects.
Running that file alone straight afterwards passed (28 of 28). This is a
timing-sensitive test, not a defect in the pipeline; it is listed under known
issues below. The 4 skipped tests were also reported as skipped in the full-gate
results recorded in #114 and #116.

The suite has grown from 100 tests when CI was set up (PB-007, October 2026,
`docs/ci.md`) to 2414 now.

### 5.2 Code-review findings and fixes

| PR   | Area          | What was wrong                                                                                                                                                                   | Fix                                                                                                                                   |
| ---- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| #114 | Correctness   | A list field ended `unsupported` even when every item verified, because the list was compared as one piece of text.                                                              | Each list item must be carried by its own verified fact; one rejected item keeps the list unverified.                                 |
| #115 | Correctness   | The verifier matched by substring (`R-1` "verified" against `R-10`); a retried field could never compile or verify; resume skipped stopped fields.                               | Whole-token value matching (`src/evidence/value-match.ts`); retries use their own evidence; resume reopens the stopped fields.        |
| #116 | Security      | One live-run approval could pay for more than one run by changing `--run-date`, `--out`, or the file's formatting.                                                               | Date checked against today's clock; a ledger outside the output folder records spent approvals; reuse detected on content, not bytes. |
| #117 | Budget & cost | Requests sent at once overspent the run budget (about 2x); a launch could overshoot its cost limit by a whole turn (7.7x in a probe); a refusal mid-launch threw away paid work. | In-flight reservations count against the budget; a turn is sent only if it fits; a mid-launch refusal keeps what was spent.           |
| #118 | Security      | DNS rebinding: the fetch guard checked a host's address, then `fetch` resolved it again, so the connection could reach a private address.                                        | The guard opens the connection itself through a vetted lookup, so the address it connects to is the one it checked.                   |
| #119 | Parsing       | `parseFloat` read leading digits only: `"21,780 sq ft"` became 21 acres, `"1,200"` became 1. Long conflict values could crash the assessor.                                      | Whole-number and area-with-unit parsers; conflict descriptions are kept within their limit.                                           |
| #120 | Budget & cost | Ctrl+C and refusals before sending were counted as model requests and failures, and the step was still marked `completed`.                                                       | A new `LaunchInterrupted` error; launches never sent are not counted, and spend from a partial launch is kept.                        |
| #121 | Scoring       | Locations agreed within 1% of degrees (about 110 km); counts and years within 1%; a reference of the wrong kind silently marked answers wrong.                                   | Locations compared by distance (100 m default); counts and years exact; reference values checked by kind.                             |
| #122 | Correctness   | Floating-point error lost a unit: 49 acres at 1 unit per 49 acres gave 0 units; FAR 0.29 × 100 gave 28.                                                                          | `floorWhole` treats a value within 1e-9 of a whole number as that number.                                                             |
| #123 | Parsing       | Pages in legacy encodings (windows-1252) reached the model garbled and were refused by extraction, so their claims could not be verified.                                        | One shared decoding rule (byte-order mark, UTF-8, HTML `meta charset`, then windows-1252) for all readers.                            |
| #124 | Correctness   | Two processes reclaiming the same stale Lead lock could both run on one workspace; release removed any lock.                                                                     | Reclaim is serialized with an exclusive file and a content recheck; release removes only its own lock.                                |
| #125 | Correctness   | A run stopped by the budget saved no result, losing fields that had already compiled.                                                                                            | A budget-exhausted run saves the result for what compiled.                                                                            |
| #126 | Budget & cost | A failed turn's diagnostics showed earlier turns' usage, recording an unreported cost as zero and double-counting in traces.                                                     | A failed turn carries its own usage, left unknown when the provider did not report it.                                                |
| #127 | Parsing       | The fetch guard trusted the server's Content-Type, so a PDF labelled as text was decoded as garbage.                                                                             | The body's own bytes (`%PDF-`) decide whether it is a PDF.                                                                            |
| #128 | Parsing       | A `find` window in `read` and `web_fetch` could leave out the matched text (long lines, multi-byte text, case-folding changes).                                                  | The window always shows the match or a note says why not; one case-fold rule for search and location.                                 |
| #129 | Budget & cost | The final review's spend was not saved to the plan, so a resumed run could spend it again.                                                                                       | The plan is saved once more after the final review, with its spend.                                                                   |
| #130 | Parsing       | Each stage normalized APNs and jurisdiction names differently, so the same parcel or county spelled two ways caused false conflicts and refusals.                                | One shared comparison rule (`src/schemas/place-identity.ts`) for APNs and jurisdiction names.                                         |

The full gate passed on each of these before merge. Test counts reported in
the pull requests rose from 2217 (#114) to 2333 (#124) as regression tests
were added.

### 5.3 Known issues

The full list, with plans, is in `Backlog_Known_Issues_Roadmap.md`. The main
ones that affect testing and results:

- **Jurisdiction matching is stricter (#130).** City and county must match
  when both names give a level, and leading zeros in an APN are kept. This
  can refuse a correct match that a person then has to review. We chose a
  false refusal over accepting the wrong parcel.
- **`find` needs the exact phrase on one line (#128).** A phrase that spans a
  line break, or has different spacing, is reported as such, not as a match.
- **Runtimes sharing one budget do not see each other's in-flight requests
  (#117).** One runtime subtracts its own pending requests, but two runtimes
  on the same budget can each pass the check at the same time
  (`docs/claude-integration.md`, "Run budget").
- **One timing-sensitive test.** The 25 ms deadline test in
  `tests/harness/claude-tool-loop.test.ts` can fail when the machine is busy
  (section 5.1). It passes when run alone. A longer deadline in the test
  would remove the flakiness.
- **Legacy encodings declared only in the HTTP header (#123).** A non-Latin
  encoding given only in the header falls back to windows-1252.
- **From D6 (section 19):**
  - No discovery: sources for a new property must be collected by hand.
  - Model answers are recorded in the run record but do not yet reach the
    result snapshot.
  - The standards check rejects model values for `standards.allowed_uses`.
  - An interrupted live run is not resumed; it needs a new authorization.
  - The live audit was not run at D6, because it needs the live run with the
    support reviewer.
- **From the PB-068 paid Lead runs:** results vary from run to run on the
  same code; `parcel.county` comes back not-found and `standards.rear_setback`
  stays derived (see `docs/d7/Backlog_Known_Issues_Roadmap.md`, known issues
  13 and 14).
  - Gaps in public data: ownership is not online, the General Plan is PDF
    maps only, and there is no County Williamson Act field.

## 6. How to run the tests

### 6.1 Prerequisites

- Node.js 22.19.0 or later (Corepack is bundled with it).
- No API key and no `.env` file are needed for any check below.

### 6.2 Install

From the repository root:

```sh
corepack enable                  # uses pnpm 11.7.0 from package.json
corepack pnpm install            # CI uses: pnpm install --frozen-lockfile
```

### 6.3 The five gates

```sh
corepack pnpm typecheck   # tsc --noEmit
corepack pnpm lint        # eslint
corepack pnpm format      # prettier --check
corepack pnpm build       # tsc -p tsconfig.build.json
corepack pnpm test        # vitest run
```

Optional sixth check: `corepack pnpm verify:harness`. `pnpm format:fix` and
`pnpm lint:fix` fix most format and lint failures.

### 6.4 One file, one test, or watch mode

```sh
corepack pnpm vitest run tests/calculations/floor-whole.test.ts
corepack pnpm vitest run -t "deadline"           # tests whose name matches
corepack pnpm test:watch                          # re-runs on file changes
```

Two harness tests and eight stand-in CLI tests start child Node processes.
They fail with `EPERM` in a sandbox that blocks child processes; run the full
suite where child processes are allowed, such as the GitHub runner
(`docs/ci.md`).

### 6.5 What CI runs, and when

The workflow `.github/workflows/ci.yml` has one job, `CI / checks`. It runs on
every push to any branch and on every pull request, on `ubuntu-24.04` with
Node 22.19.0 and pnpm 11.7.0, and stops after 15 minutes.

| Step                 | Command                          |
| -------------------- | -------------------------------- |
| Install              | `pnpm install --frozen-lockfile` |
| Format               | `pnpm format`                    |
| Lint                 | `pnpm lint`                      |
| Typecheck            | `pnpm typecheck`                 |
| Test                 | `pnpm test`                      |
| Build                | `pnpm build`                     |
| Harness verification | `pnpm verify:harness`            |

Every check runs once install succeeds, so one run reports every failure, and
any failing step fails the job. The job uses no secrets, sets
`DEEPSEEK_API_KEY` empty, gives the token read-only access, caches the pnpm
store, and cancels a run that a newer push to the same branch replaces. The
harness log is written to the job summary.
