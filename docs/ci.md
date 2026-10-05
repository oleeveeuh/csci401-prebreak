# Continuous integration (PB-007)

CI enforces the shared formatting, lint, type, test, and build requirements with
the repository's existing `package.json` scripts and pinned toolchain. The
workflow is [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

## What runs

One job, `checks` (shown in GitHub as **`CI / checks`**), runs on every push to
any branch and on every pull request. The foundation and CI workflow are now
on `main`; the workflow still checks pushes to all feature branches.

| Step                    | Command                                        | Fails the job?      |
| ----------------------- | ---------------------------------------------- | ------------------- |
| Install                 | `pnpm install --frozen-lockfile`               | Yes                 |
| Format                  | `pnpm format`                                  | Yes                 |
| Lint                    | `pnpm lint`                                    | Yes                 |
| Typecheck               | `pnpm typecheck`                               | Yes                 |
| Test                    | `pnpm test`                                    | Yes                 |
| Build                   | `pnpm build`                                   | Yes                 |
| Harness verification    | `pnpm verify:harness`                          | Yes                 |
| Harness results summary | writes the verification log to the job summary | No (reporting only) |

Every check runs once install succeeds, so a single run reports every failing
check instead of stopping at the first. Any failing step still fails the job.
The workflow contains no `continue-on-error`, no `|| true`, and no skipped
tests. The harness step runs under `set -o pipefail` so its `tee` cannot hide
the exit code.

### Pinned toolchain

| Tool             | Pin                                                                      | Source                                             |
| ---------------- | ------------------------------------------------------------------------ | -------------------------------------------------- |
| Node.js          | exactly `22.19.0`, the minimum allowed by `engines`                      | `actions/setup-node` in the workflow               |
| pnpm             | `11.7.0`                                                                 | `packageManager` in `package.json`, via Corepack   |
| Dependencies     | frozen lockfile                                                          | `pnpm-lock.yaml`                                   |
| DeepSeek Harness | exactly `0.1.5-rc.2` for the whole `@deepseek-ai/dsh*` family            | `package.json` and `pnpm-workspace.yaml` overrides |
| Runner OS        | `ubuntu-24.04`                                                           | the workflow, not `ubuntu-latest`                  |
| Actions          | pinned to commit SHAs (checkout v7.0.1, setup-node v7.0.0, cache v6.1.0) | the workflow                                       |

The "Show toolchain" step prints the Node and pnpm versions actually used in
every run.

### Cost controls

The private repository has limited Actions minutes, so the workflow:

- uses one job instead of one per check, so dependencies install once,
- caches the pnpm store, keyed on OS, Node version, and the lockfile hash
  (the cache is saved only after a successful run),
- cancels a superseded run on the same branch and event,
- stops any run after 15 minutes.

A branch with an open pull request runs twice, once for `push` and once for
`pull_request`. That is accepted while triggers cover all branches; the team
can narrow `push` to `main` if it wants to avoid those duplicate runs.

GitHub only lets a branch restore caches saved on that branch or on the
default branch. Until CI has passed on `main`, the first run on each new
branch installs without a cache (about 12 s for `pnpm install`).

## Sandbox isolation

Tests run inside a GitHub-hosted runner, which is the CI sandbox:

| Boundary         | What it provides                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Machine          | A fresh virtual machine per job, discarded afterwards. Nothing persists between runs except the pnpm store cache.                                                                          |
| Credentials      | No repository secrets are referenced. `DEEPSEEK_API_KEY` is set to an empty string for the whole job, and Vitest also forces it empty (`vitest.config.ts`).                                |
| Repository token | `permissions: contents: read`. Checkout uses `persist-credentials: false`, so the token is not left in `.git/config` for later steps or child processes.                                   |
| Model calls      | None. Tests use the credential-free `MockHarnessRuntime` or a fake SDK client. Nothing runs `--live`.                                                                                      |
| Filesystem       | Tests write only to temporary directories under `os.tmpdir()` (`prebreak-*`) and remove them afterwards.                                                                                   |
| Network          | Needed for checkout, Node download, and `pnpm install`. The checks themselves are not network-isolated; the README states `verify:harness` needs no network, but CI does not enforce that. |

The harness's own `workspace-write` sandbox is not exercised by CI: no model
session runs, so no agent shell or file tool executes.

## Child processes

### Which checks start child processes

The real-harness checks and stand-in CLI checks start child processes. Each runs the
installed harness CLI as `node <dsh>/lib/bin.js` through `spawnSync` in
[`src/harness/verify-installation.ts`](../src/harness/verify-installation.ts),
with a 120 s timeout per launch.

| Where                                                                                                           | Launches                                                                         |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `tests/harness/verify-installation.test.ts`, "boots the headless profile and verifies capabilities and sandbox" | `--profile headless --dump-config` twice, then `--profile sdk` with stdin closed |
| `tests/harness/verify-installation.test.ts`, "runs the full verification against the real installation"         | the same three launches through `runVerification`                                |
| `pnpm verify:harness` (`scripts/verify-harness.ts`)                                                             | the same three launches through `runVerification`                                |

These two tests have a 240 s Vitest timeout each. Eight further tests use small
stand-in CLI scripts: two check the child environment, three check restriction
configuration, and three check launch diagnostics. Those also launch child
Node processes. The `DeepSeekHarnessRuntime` tests in `tests/harness/adapter.test.ts`
use a fake SDK client and start no harness process. Installing dependencies
also runs native build scripts approved in `pnpm-workspace.yaml`
(`node-pty`, `koffi`, `esbuild`, `@deepseek-ai/dsh-subprocess-local`).

### Requirements and restrictions

- **The sandbox must allow restricted child processes for the complete suite.**
  The two real-harness tests and eight stand-in CLI tests fail with `EPERM` in
  the current Windows workspace sandbox. GitHub-hosted runner VMs provide a
  separate sandbox for the full checks after push. Earlier results in
  [PB-003 validation](pb-003-validation.md) describe the pre-integration suite,
  which also tested the earlier empty-child-environment behavior.
- **The harness child inherits the job environment plus `DSH_HOME`.** `runDsh`
  spawns with `env: { ...(options.env ?? process.env), DSH_HOME, ...extraEnv }`,
  so the child receives the job environment (`PATH`, `HOME`, an empty
  `DEEPSEEK_API_KEY`) with `DSH_HOME` and any per-check overrides (e.g. the
  restriction check's `DSH_PERMISSION_MODE`) applied on top. No credential
  reaches the child: `DEEPSEEK_API_KEY` is set to an empty string for the job.
- **Each launch gets a disposable harness home.** `DSH_HOME` is a fresh
  `mkdtemp` directory under the OS temp directory, deleted after the run.
- **The real adapter filters its child environment differently.** When the
  pipeline runs for real, `buildChildEnv` in
  [`src/harness/profile-config.ts`](../src/harness/profile-config.ts) passes
  an allowlist (`PATH`, `HOME`, `LANG`, `LC_ALL`, `TERM`, `TMPDIR`, `SHELL`,
  `USER`, `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`) plus `DSH_PERMISSION_MODE`
  and `DSH_HOME`. CI does not exercise that path with a real process.

## Harness integration

Prerequisites and results are kept separate. Prerequisites are what
`verify:harness` assumes; results are what it actually reported.

### Prerequisites

| Prerequisite                            | How CI meets it                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------- |
| Node.js >= 22.19.0                      | Node 22.19.0                                                                                |
| `@deepseek-ai/dsh` exactly `0.1.5-rc.2` | frozen lockfile plus pnpm overrides                                                         |
| Native addons built                     | `pnpm install` runs the approved build scripts                                              |
| Child processes may be launched         | GitHub-hosted runner                                                                        |
| Writable temporary directory            | runner temp directory                                                                       |
| No API key, no network for the checks   | `DEEPSEEK_API_KEY` empty; network not blocked (see [Sandbox isolation](#sandbox-isolation)) |

### What `verify:harness` does and does not prove

It checks the Node version, the exact harness pin, that the `headless`
profile composes, that nine required capabilities are present, that the
`workspace-write` sandbox row exists, and that the `sdk` profile starts and
exits cleanly.

The `sandbox-restriction` check launches the headless profile with
`DSH_PERMISSION_MODE="workspace-write"` actually set in the child environment.
Because `--dump-config` prints the profile's config template rather than its
resolved values, the check verifies the wiring structurally: the launch must
succeed under the env pin, the composed sandbox policy must still reference
`DSH_PERMISSION_MODE` (a harness that dropped env-driven restriction fails
here instead of silently falling back to its default), and the policy must
still resolve to `workspace-write`. It cannot prove the harness honors the
mode at run time — only a real agent session could show that.

Failure messages distinguish a blocked launch (`EPERM`/`EACCES`), timeout,
termination by signal, and a nonzero harness exit. Timeout and signal failures
retain any captured standard-error output.

### Results

Dates are Los Angeles time.

| Date       | Where                                                                                                                                                     | Node    | Result                                                                          |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------- |
| 2026-10-02 | Local baseline, macOS, `feat/foundation-setup` at `125b7da`                                                                                               | 24.15.0 | 15/15 PASS; full test suite 100/100 passed                                      |
| 2026-10-02 | GitHub Actions, `ubuntu-24.04`, `feat/pb-007-ci` at `ecc2673` ([run 37081222482](https://github.com/oleeveeuh/csci401-prebreak/actions/runs/37081222482)) | 22.19.0 | 15/15 PASS; full test suite 100/100 passed, including both process-backed tests |

The full log of every run is in that run's job summary under "Harness
integration".

## Gate verification

The gate was checked on a temporary `ci/gate-probe` branch with deliberate
failures. The probes were reverted and the branch deleted; no probe code is
on any integrated branch.

| Probe | Commit    | Change                                                   | Expected                    | Actual                                                                                                                                                         |
| ----- | --------- | -------------------------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A     | `b23545f` | `expect(1).toBe(2)` in a new test file                   | Test step and job fail      | Only Test failed, `Tests 1 failed \| 100 passed (101)`; job failed ([run 37082290315](https://github.com/oleeveeuh/csci401-prebreak/actions/runs/37082290315)) |
| B     | `d2eb427` | A reverted; `const probe: number = 'not a number'` added | Typecheck step and job fail | Only Typecheck failed, `error TS2322`; job failed ([run 37082469255](https://github.com/oleeveeuh/csci401-prebreak/actions/runs/37082469255))                  |
| C     | `891405b` | B reverted; tree identical to `feat/pb-007-ci`           | job passes                  | All steps passed, `Tests 100 passed (100)` ([run 37082551583](https://github.com/oleeveeuh/csci401-prebreak/actions/runs/37082551583))                         |

In probes A and B every other check still ran and passed, so a single run
reports exactly which gate failed. The pnpm store cache was not saved after
either failing run.

## Running the checks locally

Requires Node.js 22.19.0 or later and Corepack (bundled with Node 22).

```sh
corepack enable                  # uses pnpm 11.7.0 from package.json
pnpm install --frozen-lockfile
pnpm format
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm verify:harness
```

None of these needs an API key or a `.env` file. Run tests only inside a
sandbox. If its process policy blocks the harness launches, record those
failures and use a sandbox permitting restricted child processes (such as the
GitHub-hosted runner VM) for complete verification. Do not bypass the sandbox.
`pnpm format:fix` and `pnpm lint:fix` fix most format and lint failures.

## What CI cannot set up

Branch protection and required status checks on `main` need repository admin
access. The owner can make **`CI / checks`** a required check under
Settings → Branches once PB-001 and this workflow are on `main`.
