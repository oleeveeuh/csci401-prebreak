# Deliverable 3 integration handoff

The integrated `feat/pb-003-research-request` branch combines the sponsor request
intake, catalog, finding/output schemas, shared fixtures, input adapter, and
the current foundation/CI fixes. It is ready for publication and PR review
against `main`, subject to the final GitHub CI result. This is a tested contract
and workspace foundation, not a completed live research engine.

## Integrated sources

The locally fetched source tips on October 4, 2026 (Los Angeles) were:

| Source                  | Commit    | Relationship                                                               |
| ----------------------- | --------- | -------------------------------------------------------------------------- |
| PB-003 integration      | `00e859e` | Original intake/catalog integration                                        |
| PB-006 including PB-008 | `f52146d` | PR #10 merged PB-008 into PB-006                                           |
| PB-003 after PR #9      | `f83810b` | PR #9 merged PB-006/PB-008 into PB-003                                     |
| Current `main`          | `b113999` | Foundation, schemas/catalog, CI, harness fixes, and runtime Zod dependency |
| Local integration merge | `19b7b47` | Brought current `main` into PB-003; resolved `docs/ci.md`                  |

Normal merge commits preserve the teammates' histories. The only textual merge
conflict was in `docs/ci.md`. Its resolution retains the newer harness's actual
child-environment behavior, the launch diagnostics, and the requirement to test
only inside a sandbox. Local `main` was not modified by this integration.

The earlier [PB-003 validation handoff](pb-003-validation.md) describes a prior
snapshot. Its statements about `main`, absent PB-006 work, prior findings,
publication, and test counts should not be read as the current state.

## Fixture coverage

PB-008 already wires PB-006's valid and invalid request fixtures into the intake
tests. `tests/schemas/pb-006-fixtures.test.ts` adds eight checks: three valid
result cases, three invalid results rejected for their documented reasons, and
two checks preserving the sponsor examples' JSON data in the fixture copies.
Fixtures may have different formatting; the originals in `examples/sponsor/`
remain byte-for-byte protected.

The invalid results cover missing cited sources, a value kind inconsistent with
the field catalog, and overlap between attempted and remaining fields. The two
internal Research Packet fixtures remain reference material; these tests do not
implement or validate the internal-to-public adapter.

## Verification

All local execution was inside the Windows workspace sandbox with the existing
installed dependencies. No live model calls or paid API access were used.

| Check                                     | Result                                         |
| ----------------------------------------- | ---------------------------------------------- |
| Full final suite                          | 267 passed, 10 failed, 277 total; none skipped |
| New shared-result/provenance tests        | 8 passed                                       |
| Type checking, linting, formatting, build | Passed                                         |
| Compiled sponsor-request workspace demo   | Passed; inspector valid                        |

All ten failures are in `tests/harness/verify-installation.test.ts` and involve
child processes denied by the local sandbox. The integrated suite contains two
real-harness checks and eight stand-in CLI checks: two environment checks,
three restriction-configuration checks, and three launch-diagnostic checks.
This is why the number differs from the six blocked checks in the earlier
PB-003 snapshot. Tests were not removed or skipped to make the result green.

The package runner tried to refresh dependencies in the separate review
checkout and stopped before running checks. Validation used the already
installed tool entry points, still inside the sandbox:

```sh
node node_modules/vitest/vitest.mjs run --configLoader native --pool threads
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node node_modules/eslint/bin/eslint.js .
node node_modules/prettier/bin/prettier.cjs --check .
node node_modules/typescript/bin/tsc -p tsconfig.build.json
node scripts/create-research-workspace.mjs
```

These local checks do not replace a clean install with the frozen lockfile or
the process-capable GitHub-hosted CI sandbox. The final pushed commit must pass
CI before merging its PR into `main`. No final remote result is claimed here.

## Sponsor alignment and limits

Aaron's September 23 email and supplied Deliverable 3 research-engine package
take priority where they differ from the original capstone specification. The
integration retains the 139-field catalog, per-request field selection,
source-backed finding shapes, conflict representation, and explicit research
coverage. It does not require a separate application project ID, project type,
or target unit count. Sponsor input and output examples pass unchanged.

PB-008 now validates nonempty `existingFindings` using the team's PB-004 output
schema. Aaron only supplied an empty prior-findings example, so this is a
provisional team restriction, not a confirmed sponsor input contract. It may
reject future sponsor extensions or older workspaces that carried arbitrary
opaque findings. Supplied finding values are retained in workspace JSON;
validation does not verify their sources or mark their fields researched.
Confirm a representative nonempty example with the sponsor before treating this
restriction as final.

The demonstration initializes a workspace and leaves requested fields
unattempted. It does not read the missing sponsor PDF, perform authoritative
research, generate new cited findings, or demonstrate interrupted-run resume.
Those remain follow-up engine capabilities. PreBreak still owns its application,
project storage, external queue, final dossier assembly, and publication.

## Handoff steps

Push `feat/pb-003-research-request`, then open a PR with **base `main`** and
**compare `feat/pb-003-research-request`**. Review its final checks and request a
teammate's review before completing the merge. If `main` changes again, recheck
compatibility. PR #9 and PR #10 are already incorporated; do not merge their
changes a second time by cherry-picking.

For the Deliverable 3 report, distinguish completed interface/workspace work
and fixture verification from future live research and resume demonstrations.
An API key is unnecessary for the completed contract tests and intake demo;
no API-based research result or sponsor approval is implied by these checks.
