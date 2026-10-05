# PB-003 validation and integration handoff

This is the historical handoff for commit `00e859e`, before PB-006/PB-008 and
the newer `main` changes were integrated. Its branch positions, test counts,
opaque-prior-findings behavior, and pending-push notes describe that snapshot.
See [Deliverable 3 integration](deliverable-3-integration.md) for the newer state.

PB-003 now uses Jin's full PB-005 catalog implementation and is integrated with
PB-004's finding/result schemas, PB-007's CI workflow, and the harness diagnostics
fix. The work is on `feat/pb-003-research-request`; the user will fetch and push
through GitHub Desktop. No changes were made to `main` or the source feature branches.

## Integrated branch sources

These are the remote-tracking tips available locally on October 4, 2026
(Los Angeles). Terminal fetch could not authenticate. They are not a claim that
GitHub has no newer commits; use Fetch origin in GitHub Desktop before pushing.

| Branch                           | Integrated source commit | Contribution                                                                  |
| -------------------------------- | ------------------------ | ----------------------------------------------------------------------------- |
| `feat/pb-003-research-request`   | `05f25ab`                | Previous PB-003 implementation, already published before this session         |
| `fix/project-input-contract`     | `dbe9674`                | Earlier original-brief correction, already an ancestor of PB-003              |
| `feat/foundation-setup`          | `125b7da`                | Shared foundation, already an ancestor                                        |
| `feat/pb-005-catalog`            | `d2c1c57`                | Full sponsor catalog schema, loader, immutable lookup, protected source files |
| `feat/pb-004-findings`           | `28bf980`                | Finding/result schemas and status alignment; includes PB-005                  |
| `feat/pb-007-ci`                 | `ae184f2`                | Existing CI workflow and evidence                                             |
| `fix/harness-verify-diagnostics` | `d6c9189`                | Accurate process-launch diagnostics and restriction-check configuration       |

Normal merge commits preserve teammate history. The only textual merge conflict
was the overlapping sponsor-file formatting exclusions; it was resolved by
preserving sponsor JSON bytes while keeping the example README format-checked.
No force push, reset, rebase, branch deletion, or rewrite of published history
was performed. The pushed sponsor JSON files remain unchanged.

## What is complete

- `parseResearchRequest` and `initializeResearchWorkspace` use PB-005's immutable
  `requestedFieldLookup` by default. Callers no longer need a temporary adapter.
- The compatible `createRequestedFieldLookup` export now lives with PB-005 and
  uses its full `FieldCatalog` validation, including custom catalog files.
- Workspace inspection checks saved catalog identity, version, and ID membership
  against the loaded catalog. Changing both a saved request and its snapshot to
  include an invented ID no longer bypasses validation.
- The built CLI uses the same validated catalog. Its bundled example files work
  independently of the caller's current directory, and an explicit `--catalog`
  override goes through the full loader.
- A request/workspace/result integration test uses Aaron's unchanged examples
  through PB-003, PB-005, and PB-004 and checks consistent requested-field scope.
- The existing `research-engine-1` layout is preserved. Original PB-003 workspaces
  using the same catalog remain compatible; the legacy project format remains
  a separate demonstration.

The intake continues to preserve opaque prior findings, keep supplied claims
separate from resolved facts, and record documents as reference-only. PB-004's
output schemas do not establish the missing nonempty `existingFindings` input
format. Research execution, extraction, progress-aware resume, producing/exporting
results, and source verification remain separate engine tasks. This completes
the PB-003 catalog integration, not the entire Deliverable 3 research engine.

## Verification on October 4

The saved September 27 PB-003 example also passed the updated inspector unchanged.

All tests and examples ran in the existing Windows workspace sandbox. No live
model calls, private credentials, or tests outside the sandbox were used.

| Check                                                              | Result                                   |
| ------------------------------------------------------------------ | ---------------------------------------- |
| Focused intake/workspace/catalog/finding/output tests              | 101 passed across 5 files                |
| Full suite                                                         | 243 passed, 6 failed across 14 files     |
| Typecheck, lint, formatting, production build                      | Passed                                   |
| Built sponsor example with default catalog                         | Passed; inspection valid                 |
| Built example from another working directory with explicit catalog | Passed; inspection valid                 |
| Sponsor contract provenance tests                                  | Passed for all three supplied JSON files |

All six failures are child-process checks in `verify-installation.test.ts`:
headless profile boot, full installation verification, and four stand-in CLI
checks covering environment isolation, permission-mode injection, missing policy
configuration, and timeout reporting. Each failed launch reports `EPERM` before
the child executes. The diagnostics branch added four of those tests, explaining
the increase from the two failures recorded on September 27. None was removed,
skipped, or run outside the sandbox. The complete suite is not green locally;
the integrated commit still needs its GitHub-hosted sandbox CI run after push.

Reproduce the focused check inside a sandbox:

```sh
corepack pnpm test --configLoader native --pool threads tests/schemas/research-request.test.ts tests/workspace/research-workspace.test.ts tests/schemas/field-catalog.test.ts tests/schemas/finding.test.ts tests/schemas/output.test.ts
```

Run the compiled intake demonstration inside a sandbox:

```sh
corepack pnpm build
corepack pnpm workspace:research-example
```

## Version control and publishing

Local `main` and the last-fetched `origin/main` both point to `c8bef49`, the initial
repository commit. Its reflog shows creation at clone, not an accidental reset.
Most project files live on feature branches, so switching to `main` makes the
working tree look almost empty. This is expected until the team integrates its
work into the shared branch. Do not reset `main` to fix that display.

The fetch configuration already covers all branches. All locally available
source branch tips above are included in PB-003. No PB-006 branch is present in
the current remote-tracking refs, although the task is assigned to Kamal on the
board. Fetch origin may reveal newer work; its absence here does not prove it
has not been pushed to GitHub under another name.

1. In GitHub Desktop, select this repository and `feat/pb-003-research-request`.
2. Click **Fetch origin**. You do not need to check out or pull every source
   branch; fetching updates the remote-tracking refs used for integration.
3. If Desktop reports new commits to pull, or teammates' source tips changed,
   integrate those before pushing. Do not force push over newer work.
4. With the intended changes committed and no incoming updates, click **Push
   origin**. A larger commit count includes the preserved teammate histories.
5. Review the resulting **CI / checks** run. Its fresh GitHub-hosted VM is the
   sandbox for the six process checks blocked locally; do not claim it passed
   before reading the result.
6. Open a pull request into the team-agreed integration branch. Choosing `main`
   would bring in the foundation and all included feature work, not just the
   final small catalog wiring change. Review that scope with the team; this task
   does not automatically merge or configure branch protection.

## Review handoff

Review `research-request.md` for the API, provisional assumptions, and persisted
file contract. The remaining human steps are publication, CI review, and teammate
review/merge. No sponsor approval or teammate approval is claimed. Status Report 4
describes the earlier state and was not rewritten.

Historical baseline: September 27 PB-003 had 40 new tests, 112 focused tests,
and 175/177 full-suite tests passing, with the temporary catalog adapter still
present. The October 4 results above supersede that implementation handoff.
