# Post-Deliverable 3 local integration

Prepared October 14, 2026. Requirements follow Aaron Cassar's September 23
research-engine package. Prebreak owns application storage, queues, final dossier
assembly and publication. This work supplies engine infrastructure only.

## Branch and history

`integration/post-d3-foundation` starts at local `main` `7c2f539`. Local refs were
checked against the handoff; no fetch, push, remote merge or GitHub API check was
performed. FETCH_HEAD was last written October 13 at 23:55 Los Angeles time.
The live Trello board had no PB-019 through PB-021 cards before creation in Ian's
list. Existing teammate ownership was preserved. Main and the detached PB-003
review worktree were not changed.

History-preserving merges, with no textual conflicts:

| Source tip | Included work                                            |
| ---------- | -------------------------------------------------------- |
| `2eca28f`  | PB-011; includes PB-010 `d250cf1` and PB-009 `3c2adca`   |
| `78ccc36`  | Reject Windows path aliases at intake                    |
| `cb0d8ae`  | Bounded reads; includes descriptor-close guard `c3c36f9` |
| `08cb8fd`  | Pair normalized manifest paths to request references     |
| `f0299e2`  | Guard workspace inspector stat races                     |

PB-014 remains present from main. Coverage records are current progress; the
planning lists are the initial snapshot. Internal attempted work without a
finished finding remains public remaining scope. No resume implementation or
connection of the legacy Workspace Lead to stakeholder requests is claimed.

## Shared artifact boundary

`src/orchestration/task-artifacts.ts` is the small shared prerequisite for the
three sibling features. It validates saved stakeholder task identity, catalog
and manifest pairing, bounds JSON artifact reads/writes to 16 MiB, rejects path
traversal, device aliases and links/junctions below the selected root, and
canonicalizes JSON object keys while preserving array order.

`publishArtifact` flushes a uniquely named exclusive temporary file, then links
it to its final name atomically without replacement. An identical retry succeeds;
different bytes at the same name reject. A crash before linking leaves an ignored
`.tmp`; after linking the final file is complete (the temporary hard link may
remain). This requires a filesystem supporting same-volume hard links (tested
on local NTFS; CI uses a local Linux filesystem). There is no fallback to a
partial direct write. File fsync is used; power-loss directory durability is not
guaranteed. Failed pre-publication writes can leave temporary files for manual
inspection. No automatic deletion or overwriting of older results occurs.

Callers own the workspace and serialize orchestration. Checks reject static
symlink escapes; they are not a security boundary against a hostile process
concurrently replacing directories or mutating hard-linked files. Run in a
controlled workspace under OS sandboxing. This helper does not change existing
PB-010 or PB-011 persistence semantics.

## Local sandbox verification

Node 24.14.1; dependencies already installed from the repository lockfile. `pnpm`
was not on PATH, so installed Node CLI entrypoints were used. No test was
escalated, removed, or weakened. Standard Vitest config bundling hit startup
`spawn EPERM`; native config loading with thread workers runs the same tests:

```powershell
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node node_modules/prettier/bin/prettier.cjs --check .
node node_modules/eslint/bin/eslint.js .
node node_modules/vitest/vitest.mjs run --configLoader=native --pool=threads --maxWorkers=1
node node_modules/typescript/bin/tsc -p tsconfig.build.json
node scripts/demo-foundation.mjs
```

Run these only inside a sandbox. The merged teammate suite produced 417 passed,
10 failed, 3 existing Windows skips across 21 files. The failures are the ten
real/stand-in harness child-process checks blocked by EPERM. The shared artifact
suite adds 3 passing tests (immutable retry/collision, containment/read bounds,
saved task/manifest checks). Typecheck, lint, formatting and build pass after the
shared helper fixes. The fixture demo produces an isolated `tmp/foundation-demo-*`
workspace, saves the nine PB-010 files plus field coverage, shows five pending
fields and a missing example PDF. It does not manufacture that missing document.

Full process-capable verification remains for the existing GitHub Actions
Ubuntu 24.04 sandbox, Node 22.19.0 / pnpm 11.7.0 frozen install, including harness
verification. Historical PR #12 results are not evidence for this branch.

## Review and contribution

In GitHub Desktop select this repository and `integration/post-d3-foundation`,
then Publish branch/Push origin. Create a PR with base `main`, compare
`integration/post-d3-foundation`. Ian controls all remote operations. If main
has advanced, fetch with Desktop and review the diff before merging it locally.

Proposed PR title: **Integrate post-D3 manifest, stakeholder workspace and coverage**.
Body: Integrates PB-009/PB-010/PB-011 with main's PB-014 and the five existing
follow-up fixes, preserving branch history. Adds a shared immutable artifact
boundary for the next engine features. Local sandbox type/lint/format/build and
fixture checks pass; ten harness subprocess tests remain blocked by EPERM and
three existing platform-specific tests skip on Windows. Require the current
Actions result before merge.

Contribution: integrated the team's later workspace work, retained defensive
fixes, verified combined behavior in a sandbox, and established shared safe
derived-artifact storage. This is separate from Report 5's earlier PB-003/D3 work;
hours are for Ian to estimate. Mentor explanation: the engine now has one
consistent local foundation for documents and field progress, with an explicit
record of what could and could not be tested here.
