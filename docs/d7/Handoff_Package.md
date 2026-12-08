# Prebreak — Handoff Package (Deliverable 7)

CSCI 401, Fall 2026, Team 2 "Prebreak" (Olivia Liau, Ian Gravallese, Jin Yang,
Kamal Nallandighal, Rishi Sujit).

Written December 6, 2026, against `origin/main` at commit `a2e2342`. It is for
Aaron Cassar (stakeholder, Prebreak) and for a developer who takes the project
over with no access to the team. It says who owns each thing today, what the
stakeholder receives, how each thing moves to him, and what stops working
when. It links to the other D7 documents and does not repeat them.

**Updated December 7, 2026, for the submission.** Since this was written,
the final release `v1.0.1-d7` was tagged at `704ea51` (PR #146), and all
D7 documents (index rows 1–9 and 11) were merged into `main`. The release
rows in sections 1, 2 and 10 and open items 4 and 5 below reflect that; the
other [C] checks are as of December 6.

Every state below is marked as one of three kinds:

- **[C]** checked on December 6, 2026, against the repository or the vendor's
  own page (the checks are in section 10);
- **[R]** reported by the team, with the document named;
- **[N]** not confirmed, with the person who can confirm it.

## 1. What is handed over

| Item                    | Where                                                           | State on December 6, 2026                                                                                                                                      |
| ----------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source code             | Repository, branch `main`                                       | [C] `a2e2342`, 40 commits past the release tag                                                                                                                 |
| Release                 | Tag `v1.0.1-d7` on commit `704ea51`                             | [C] The final release (December 7), including the December 6 Lead-run fixes and the D7 documents. `v1.0.0-d7` (`b8d92a4`) is the earlier tag                   |
| D7 documents on `main`  | `docs/d7/`, index at `docs/deliverable-7.md`                    | [C] Testing and QA Summary, Security/Privacy and Accessibility/UX Notes, Backlog/Known Issues/Roadmap (each with a PDF), Changelog, Demo Walkthrough           |
| D7 documents not merged | Branches `docs/d7-how-to-guide` and `docs/d7-handoff-checklist` | [C] System Overview and Architecture, Setup and Deployment Guide, Operations Runbook, API and Data Reference, README_QuickStart, Handoff Checklist (section 2) |
| This document           | `docs/d7/Handoff_Package.md`                                    | [C] On branch `docs/d7-handoff-package`, not merged                                                                                                            |
| Demo video              | `Team2_Project_D7_Demo.mp4`                                     | [C] Not in the repository. [R] Being recorded; [Demo Walkthrough](Demo_Walkthrough.md) is its script                                                           |
| Paid-run results        | Branches `results/*`                                            | [C] Three branches that are not part of `main` (section 6)                                                                                                     |
| Configuration template  | `.env.example`                                                  | [C] 11 variables; one variable the code reads is missing from it (section 5)                                                                                   |
| Backlog board           | Trello board "CSCI-401 Team 2"                                  | [C] Exists; one admin, four members (section 4)                                                                                                                |
| Secrets                 | —                                                               | None are handed over. The stakeholder creates his own keys (section 5)                                                                                         |

## 2. Code and repository

- **URL:** <https://github.com/oleeveeuh/csci401-prebreak>. There is one
  repository. [R] It is private, and `oleeveeuh` is a team member's personal
  account, not an organization (Operations Runbook, "Post-handoff ownership
  and expiry", names the same owner). The owner can confirm both at Settings.
- **Default branch:** `main` [C].
- **Release:** the final tag is `v1.0.1-d7`, on `704ea51` (December 7) [C]:
  it includes the Lead-run fixes and every D7 document. Before it,
  `v1.0.0-d7` (`b8d92a4`, December 5) was the only tag, and `main` was 40
  commits past it; 35 of the 74 changed files are under `src/`
  and `scripts/`, so the tag is not the code that made the reported runs. The
  [Changelog](ChangeLog_and_Version_History.md) has a 1.0.1 entry marked "Not
  yet tagged" [C].
- **CI:** one workflow, `.github/workflows/ci.yml`, on every push and pull
  request: format, lint, typecheck, test, build, and `verify:harness`. It
  references no repository secret, its token is read-only, and its actions
  are pinned by commit [C]. Details: `docs/ci.md` and the Setup and Deployment Guide's
  section on CI.
- **Branches:** 137 remote branches; 124 are merged into `main` and can be
  deleted [C]. The 12 that are not merged:

| Branch                                                                                                                            | What it is                                                                                         | What should happen                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `docs/d7-how-to-guide`                                                                                                            | System Overview, Setup guide, Operations Runbook, API reference                                    | Merge. It adds the same two files as the branch below (section 9)                                             |
| `docs/d7-olivia-overview-setup`, `docs/d7-quickstart`, `docs/d7-handoff-checklist`                                                | Stacked: System Overview and Setup guide, then QuickStart, then the Handoff Checklist              | Merge the last one after the duplicate is settled; it contains the other two                                  |
| `results/sanger-lead-runs-2026-12-06`, `results/sanger-live-run-2026-11-18`, `results/sanger-dry-run-2026-11-18`                  | Run outputs. They share no history with `main` and are never merged                                | **Keep.** They are the only stored copy of the paid-run results. Do not delete them when cleaning up branches |
| `add-claude-github-actions-1791968556778`                                                                                         | Two unused workflows from October 14 that would need a `CLAUDE_CODE_OAUTH_TOKEN` repository secret | Delete, unless the new owner wants automated review and adds his own token                                    |
| `docs/deliverable-4-olivia`, `feat/pb-035-document-research-agent`, `fix/harness-verify-diagnostics`, `fix/launch-failure-stderr` | From October and November, 1 to 9 commits not in `main`                                            | [N] Whether anything in them is still needed: Olivia. Otherwise delete                                        |

## 3. Access

**Today.** The owner is the personal account `oleeveeuh` [R]. Who the
collaborators are, and whether the stakeholder has any access, is [N]: the
owner can read it at Settings → Collaborators.

**What the stakeholder gets: ownership, by transfer.** GitHub's documentation
says a repository owned by a personal account "has two permission levels: the
repository owner and collaborators", and that collaborators can read and
write [C]. There is no admin role to grant, and the REST `permission`
setting is "Only valid on organization-owned repositories" [C]. A
collaborator cannot change settings, visibility, or collaborators, or delete
the repository. Owner access therefore means transferring the repository.

1. The stakeholder names the GitHub account or organization that will own the
   repository. It "must not have a repository with the same name, or a fork
   in the same network" [C].
2. Until the transfer, the owner adds him at Settings → Collaborators → Add
   people. This gives read and write access only.
3. The owner opens Settings → General → Danger Zone → Transfer ownership and
   enters the new owner. The new owner gets an email and must accept "within
   one day", or the invitation expires [C].
4. Transfer after the course confirms that grading is complete, because the
   graders use today's URL [N: course mentor].

**What changes after a transfer** [C, from GitHub's transfer page]:

- Issues, pull requests, wiki, stars, and watchers move with it. Webhooks,
  secrets, and deploy keys "remain associated"; this repository has no
  secrets that CI uses.
- "All links to the previous repository location are automatically
  redirected", including `git` remotes. The redirect is lost for good if a
  new repository or fork is created at the old name. The D7 documents contain
  the old URL and should be updated.
- "The original owner of the repository is added as a collaborator" and
  "other collaborators ... remain intact". The new owner removes the student
  accounts when he no longer wants them to have access.
- The page does not say what happens to releases or to Actions settings. [N]
  After the transfer the new owner checks the Releases page and the Actions
  tab, and pushes one commit to see CI run under his account.

## 4. Accounts and services

Nothing the code needs is tied to a shared login. Each service is used with a
personal account, so nothing has a password to hand over.

| Service                      | Used for                                                                                                         | Owner today                                                                                                              | What the stakeholder needs                                                                                                                 | Two-factor and recovery            |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| GitHub                       | The repository, CI (Actions), releases                                                                           | [R] Personal account `oleeveeuh`                                                                                         | A transfer (section 3)                                                                                                                     | On his own account; nothing shared |
| Anthropic API (Claude)       | Every paid run: `lead:run`, `lead:follow-up`, `evaluation:run --live`, `audit:run --live`, `claude:smoke --live` | [R] The first key and its credit came from Prebreak (Doug Waters). [N] Which account the replacement key belongs to: Jin | His own Console account and key. Nothing is transferred. A spending limit set in the Console first is advised (Setup and Deployment Guide) | His own account                    |
| Langfuse (cloud)             | Optional tracing of runs                                                                                         | [R] A team member's project, to which the team was invited (`docs/team-observability-setup.md`, "Option A")              | His own project and key pair, if he wants traces (same document, "Option B"). The team's project is not transferred                        | His own account                    |
| DeepSeek API                 | Only the harness's default model route (`workspace:example --live`); not `lead:run`                              | [N] Whether the team ever held a key: Olivia                                                                             | His own key, only if he uses that route                                                                                                    | His own account                    |
| npm registry                 | `pnpm install`, including the pinned `@deepseek-ai/dsh` packages                                                 | No account                                                                                                               | Nothing                                                                                                                                    | —                                  |
| Trello                       | The backlog: the PB-numbered cards that code comments and documents cite                                         | [C] One team member (Ian) is the only admin of the board and its workspace; four members                                 | Nothing to run the system. If he wants the card history: an invitation as board admin, or an export. [N] His choice                        | His own account, if he joins       |
| Slack and Discord            | Team and stakeholder messages                                                                                    | Personal accounts                                                                                                        | Nothing. Keys were posted in both (section 5)                                                                                              | —                                  |
| County and city record sites | Public sources that runs fetch                                                                                   | No account                                                                                                               | Nothing. Some sites refuse automated download                                                                                              | —                                  |

Not used: a hosting provider, a database service, a domain registrar,
analytics, error monitoring, or a design tool [C: none is referenced in the
code, the workflow, or `package.json`].

## 5. Secrets and configuration

**The template.** `.env.example` names 11 variables: `ANTHROPIC_API_KEY`,
`CLAUDE_MODEL`, `CLAUDE_ROLE_MODELS`, `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`,
`DSH_HOME`, `DSH_PERMISSION_MODE`, `LANGFUSE_BASE_URL`,
`LANGFUSE_CAPTURE_CONTENT`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`. Each
is explained in the Setup and Deployment Guide's section on environment
variables. Compared with what `src/` and `scripts/` read [C]:

- All 11 are used by the code.
- One variable is read and is not in the template: `PREBREAK_LIVE_LEDGER`
  (`scripts/run-evaluation-case.mjs`). It is optional and moves the folder
  that records spent live-run authorizations; the default is
  `~/.csci401-prebreak/live-authorizations`. It is described in
  `docs/evaluation-run.md`.
- Two comments in the template are out of date: it says CI uses repository
  secrets for Langfuse (the workflow uses none), and it calls
  `DEEPSEEK_API_KEY` required for live runs (`lead:run` needs only
  `ANTHROPIC_API_KEY`).

**The rule.** No secret is transferred, by any channel. The stakeholder
creates his own keys in his own accounts and puts them in a `.env` file that
Git ignores. Live-run authorization files (`authorization*.json`) are also
ignored; they permit spending and are not credentials.

**Keys that were exposed.** No values are recorded here.

| Key                                     | What happened                                                                                                    | State and next step                                                                                                                             |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| First Anthropic key (Prebreak's credit) | [R] Shared in plain text in a Slack post on October 21. Rejected by the API as invalid on December 4 (team chat) | [N] Whether it was revoked or expired: the account holder (Doug Waters) confirms in the Console that it is deleted, and reviews its usage       |
| Replacement Anthropic key               | [R] Used for the December 6 paid runs, then shared in the team's chat in plain text that evening                 | [N] Not known to be revoked. The account holder (Jin can name the account) revokes it when the demo recording is finished and reviews its usage |
| Langfuse keys                           | [R] One key pair per developer (`docs/team-observability-setup.md`); no exposure on record                       | Revoked with the team's project, or when the team stops using it                                                                                |
| Keys in the repository                  | [C] None found in `main`, the D7 branches, the results branches, or the history of any branch (section 10)       | —                                                                                                                                               |

**Rotation steps** are in the Operations Runbook, "Keys, secrets, and
rotation", and in `docs/team-observability-setup.md`, "Rotation and removal".

## 6. Data and artifacts

- **No database.** All state is files in a run's workspace folder (Operations
  Runbook, "What a run leaves behind").
- **Data contracts:** the Zod schemas in `src/schemas/`, described in the API
  and Data Reference and in `docs/input-contract.md`,
  `docs/adr/0001-output-contract.md`, `docs/research-result-export.md`, and
  `docs/evidence-store.md` [C: all exist].
- **Example and test data:** `examples/lead/sanger-site-no-documents/` (the
  22-field Sanger request), `examples/evaluation/sanger-run-01/` (saved
  public sources and the reference), and synthetic fixtures in `tests/` and
  `scripts/fixture-*.mjs`. Tests need no key [C: CI runs them with none].
- **Kept out of Git on purpose** [C: `.gitignore`]: four Sanger sources (the
  county parcel GeoJSON, the Williamson Act files, the Sanger land-use map,
  and the Fresno County General Plan), for licence or size. Their URLs and
  hashes are in `examples/evaluation/sanger-run-01/sources.manifest.json`. A
  new developer runs `node scripts/sanger-bundle.mjs fetch`, then
  `node scripts/sanger-bundle.mjs manifest` to check the hashes, and saves by
  hand in a browser any file a site refuses to serve to a script. Also
  ignored: `.env`, `authorization*.json`, `dist/`, `workspaces/`, `tmp/`.
- **Run results:** the three `results/*` branches [C]. The December 6 branch
  holds runs 8, 9, 12, and 13 with a README; runs 12 and 13 are the result to
  report. [N] Other runs' workspaces exist only on the machine that made
  them: Jin.
- **Traces:** [N] whether the paid runs were exported to the team's Langfuse
  project: Jin, Olivia. If that project is on the free plan, Langfuse's
  pricing page lists "30 days data access" [C].
- **Backup:** the GitHub repository is the only copy of the code, documents,
  and results that the team shares. Nothing is backed up on a schedule. The
  new owner should keep his own clone (`git clone --mirror`). Archiving one
  run: Operations Runbook, "Backups and restore".
- **Release, rollback, smoke test:** a release is a tag on `main` with a
  GitHub release (README_QuickStart, "Deploy in 5 steps"). Rollback is a
  checkout of an earlier tag, then install and build. The smoke test is
  `pnpm install --frozen-lockfile`, `pnpm verify:harness`, `pnpm test`,
  `pnpm build`, and `pnpm evaluation:run` (a dry run: no key, no cost). [R]
  It passed at `v1.0.0-d7` (Handoff Checklist, "Verification log"). [N] It
  has not been repeated at `a2e2342`: whoever makes the final tag.

## 7. Other artifacts

- **Trello board:** <https://trello.com/b/sasjeA5u/csci-401-team-2>. Card
  numbers (PB-nnn) appear in code comments, commit messages, and
  the [Backlog](Backlog_Known_Issues_Roadmap.md), which is complete without
  the board.
- **Scripts under `scripts/` that have no `pnpm` command** [C]. All need
  `pnpm build` first, because they import `dist/`:
  - `node scripts/score-lead-run.mjs <workspace> [reference.json]` scores a
    Lead run against the reference. Offline.
  - `node scripts/score-evaluation-run.mjs <run-dir>` and
    `node scripts/score-run.mjs <result> <reference.json>` do the same for an
    evaluation run and for one result file.
  - `node scripts/inject-failures.mjs` injects failures into a dry run and
    prints how the engine recovered. Offline.
  - `node scripts/sanger-bundle.mjs fetch|manifest` downloads and hashes the
    Sanger sources (section 6).
  - Eight demonstrations on synthetic data, with no key:
    `demo-development-standards`, `demo-document-extraction`,
    `demo-evidence-store`, `demo-foundation`, `demo-integrated-artifacts`,
    `demo-parcel-assessor`, `demo-phase3`, `demo-research-result`. Run
    `node scripts/<name>.mjs`.
  - Not run directly: `dist-freshness.mjs`, `evaluation-console.mjs`,
    `synthetic-pdf.mjs`, and the nine `fixture-*.mjs` files are modules the
    other scripts import.
- **Earlier deliverables:** `docs/deliverable-*.md` (D3 to D6).
- **Do not exist for this project:** design files (there is no user
  interface), a domain or DNS record, analytics, a hosted deployment, a
  database, scheduled jobs.

## 8. Expiry and deactivation dates

| Item                                                                  | End date                                                                                                                    | What stops working                                                                                                              |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| First Anthropic key                                                   | [R] Already rejected on December 4, 2026                                                                                    | Nothing more                                                                                                                    |
| Replacement Anthropic key                                             | [N] When the account holder revokes it, after the demo recording: Jin                                                       | Paid runs with that key. Dry runs and tests are unaffected                                                                      |
| Anthropic credit supplied by Prebreak                                 | [N] Balance and expiry: Doug Waters (Console → Billing)                                                                     | Paid runs on that account                                                                                                       |
| Team's Langfuse project                                               | [N] Plan and end date: Olivia. On the free plan, "30 days data access" [C]                                                  | Access to the traces of the team's runs. Runs are unaffected                                                                    |
| Repository under a student's personal account                         | None on record. [N] Olivia                                                                                                  | If the account closes before a transfer, the repository and CI go with it                                                       |
| Team members' availability                                            | [R] Final presentations are due December 9, 2026; the course guide says it keeps no code, credentials, or access afterwards | Questions to the team                                                                                                           |
| Trello board (one team member's free workspace)                       | None on record. [N] Plan limits: Ian                                                                                        | Card history only                                                                                                               |
| Claude model `claude-sonnet-5-5` (the default)                        | [C] Active; retirement "Not sooner than September 28, 2027"                                                                 | Paid runs fail until the model list in `src/harness/claude-config.ts` is changed; it accepts only the two model IDs listed here |
| Claude model `claude-haiku-5-5`                                       | [C] Active; "Not sooner than October 7, 2027"                                                                               | Runs that select it                                                                                                             |
| Claude model `claude-haiku-4-5-20251001` (an example in the template) | [C] Active; "Not sooner than October 15, 2026", a date already past                                                         | Only the harness example that names it                                                                                          |
| Claude prices written into `src/harness/claude-config.ts`             | None. [N] Anthropic's pricing page                                                                                          | The cost ceilings measure the wrong amount if prices change                                                                     |
| Node.js (`engines` requires 22.19.0 or later; CI uses 22.19.0)        | [N] End of support for Node 22: <https://nodejs.org/en/about/previous-releases>                                             | Nothing at once; CI should move to a supported version                                                                          |
| pnpm 11.7.0 (`packageManager`)                                        | None                                                                                                                        | —                                                                                                                               |
| DeepSeek Harness `0.1.5-rc.2` (a release candidate, pinned exactly)   | None on record. [N] Whether the registry keeps release candidates: the package's publisher                                  | A fresh `pnpm install` fails if the version is withdrawn                                                                        |
| CI runner image `ubuntu-24.04` and three actions pinned by commit     | [N] GitHub's runner-image notices                                                                                           | CI, until the workflow is updated                                                                                               |
| Live-run authorization files                                          | Single use, dated [R: Setup and Deployment Guide]                                                                           | A used or wrongly dated file is refused                                                                                         |
| URLs of saved public sources                                          | None; they may change                                                                                                       | `sanger-bundle.mjs fetch` for that source                                                                                       |

Anthropic gives "at least 60 days' notice before retirement" of a model and
announces it at
<https://platform.claude.com/docs/en/about-claude/model-deprecations> [C].
There are no free trials, student credits, or sandbox environments on record
[R: Handoff Checklist, "Expiry dates noted"].

## 9. Open at handoff

| #   | Item                                                                                           | Owner                           | Next step                                                                                                      |
| --- | ---------------------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1   | The stakeholder does not own the repository                                                    | Olivia, Aaron                   | Aaron sends his GitHub username; collaborator now, transfer after grading (section 3)                          |
| 2   | The replacement Anthropic key is exposed and may still work                                    | The account holder; Jin         | Revoke it after the demo recording; review usage                                                               |
| 3   | The first key's revocation is not confirmed                                                    | Doug Waters                     | Confirm in the Console                                                                                         |
| 4   | Resolved December 7: every D7 document is on `main`, one version each (PRs #137–#146)          | Kamal, Olivia                   | None                                                                                                           |
| 5   | Resolved December 7: `v1.0.1-d7` tags `704ea51` (PR #146)                                      | Rishi (changelog), Olivia (tag) | Repeat the smoke test at `v1.0.1-d7`                                                                           |
| 6   | The demo video is not stored or linked                                                         | Olivia                          | Record it; attach it to the release if it is too large for Git; link it from the QuickStart and the index page |
| 7   | `PREBREAK_LIVE_LEDGER` is missing from `.env.example`, and two of its comments are out of date | The next developer              | A small pull request                                                                                           |
| 8   | The setup guide has not been followed from scratch by a person who did not build the system    | Any team member                 | Handoff Checklist, "Verification log", entry 3                                                                 |
| 9   | Stakeholder sign-off                                                                           | Aaron                           | The team's email asks for approval or requested edits within 48 to 72 hours                                    |
| 10  | The Trello board has one admin and the stakeholder is not on it                                | Ian                             | Invite Aaron as admin, or export the board, as he prefers                                                      |
| 11  | The traces of the team's runs sit in a team member's Langfuse project                          | Olivia                          | Export what the stakeholder wants, then revoke the team's keys                                                 |
| 12  | Unmerged and merged branches are not cleaned up                                                | Olivia                          | Section 2; keep the `results/*` branches                                                                       |

Known product issues and the roadmap are in the
[Backlog](Backlog_Known_Issues_Roadmap.md); test gaps are in the
[Testing and QA Summary](Testing_and_QA_Summary.md); security limits are in
the
[Security, Privacy, and Accessibility/UX Notes](Security_Privacy_and_Accessibility_UX_Notes.md).

## 10. How this was checked

Checked on December 6, 2026, between 10:45 and 11:30 PM Pacific, from a clone
fetched that evening, against `origin/main` at `a2e2342` (the merge of pull
request #139). Pull requests, collaborators, repository settings, and CI
results on GitHub were not visible to these checks.

| Check                                                                     | Result                                                                                                                                                                                  |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Variables in `.env.example` against those read under `src/`, `scripts/`   | All 11 are used; `PREBREAK_LIVE_LEDGER` is read and not listed                                                                                                                          |
| Key patterns (`sk-ant-`, `sk-lf-`, `pk-lf-`, `sk-ds-`) in the tree        | `main`: 34 matches in 9 files, all short placeholders in `.env.example`, one demo script, and tests. `docs/d7-how-to-guide` adds 8 placeholders in its Setup guide. Results branches: 0 |
| The same patterns, 36 or more characters long, in the history of all refs | 519 commits searched; no commit adds or removes such a string                                                                                                                           |
| Secrets used by CI                                                        | None. `ci.yml` is the only workflow on `main`                                                                                                                                           |
| Links on the index page and in the QuickStart                             | Every relative link resolves, on `main` for the index page there and on `docs/d7-handoff-checklist` for its index page and QuickStart                                                   |
| PDFs under `docs/d7/pdf/`                                                 | `main`: 3 files, 5 to 11 pages. `docs/d7-how-to-guide`: 4 new files, 13 to 19 pages. `docs/d7-handoff-checklist`: 3 new files, 7 pages each. All open                                   |
| Remote branches not merged into `main`                                    | 12 of 137 (section 2)                                                                                                                                                                   |
| Tag and distance                                                          | December 6: `v1.0.0-d7` → `b8d92a4`, `main` 40 commits ahead. December 7: `v1.0.1-d7` → `704ea51`                                                                                       |
| Trello board roles                                                        | One admin, four members                                                                                                                                                                 |
| GitHub documentation                                                      | Permission levels for a personal-account repository; REST "Add a repository collaborator"; "Transferring a repository" (docs.github.com)                                                |
| Anthropic and Langfuse pages                                              | Model deprecations (platform.claude.com); pricing (langfuse.com/pricing)                                                                                                                |

Not run: the test suite, the smoke test, and any paid or live command.
