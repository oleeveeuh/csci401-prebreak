# Prebreak — Handoff Checklist and Verification Log (Deliverable 7)

CSCI 401, Fall 2026, Team 2 "Prebreak" (Olivia Liau, Ian Gravallese, Jin Yang,
Kamal Nallandighal, Rishi Sujit).

Completed and dated against the D7 handoff checklist. Status legend:
**Done** (evidence recorded here), **Pending** (owner and next action
named), **N/A** (justified below). This log is the source of truth for
row 11 of `docs/deliverable-7.md`; update it as items close.

## Summary

| #   | Checklist item                 | Status                        | Owner              | Evidence / next action                                                                 |
| --- | ------------------------------ | ----------------------------- | ------------------ | -------------------------------------------------------------------------------------- |
| 1   | Stakeholder owns everything    | Pending                       | Olivia             | Admin invite ready to send (item 1 below); transfer at course end if required          |
| 2   | Logins handed over safely      | Done (no shared logins exist) | Olivia             | Item 2: access is per-account; recovery never sits with the team                       |
| 3   | Config template included       | Done                          | Olivia             | `.env.example` + Setup Guide §3 (every variable explained)                             |
| 4   | Instructions proven to work    | Verified 2026-12-06           | Olivia             | Fresh-clone run at `v1.0.0-d7` — log entry 1; one human non-builder pass still planned |
| 5   | Live site works (smoke test)   | N/A — analog passed           | Olivia             | No hosted site; release smoke test passed in log entry 1                               |
| 6   | "In case of trouble" guide     | Pending                       | _row 3 owner TBD_  | `Operations_Runbook.pdf` (index row 3)                                                 |
| 7   | Quick API/data guide           | Pending                       | _row 4 owner TBD_  | `API_and_Data_Reference.pdf` (index row 4)                                             |
| 8   | How to run tests + gaps        | Done                          | Rishi              | QA Summary §3–§5 (PR #131)                                                             |
| 9   | To-do list with priorities     | Done                          | Rishi              | Backlog §3–§5 (PR #131)                                                                |
| 10  | Changes documented + final tag | Pending                       | Rishi + Olivia     | Changelog current through #130; final re-tag at submission (log entry 2)               |
| 11  | Demo video saved and linked    | Pending                       | _row 10 owner TBD_ | `Team2_Project_D7_Demo.mp4` (index row 10)                                             |
| 12  | Expiry dates noted             | Done (inventoried 2026-12-06) | Olivia             | Expiry inventory below                                                                 |
| 13  | Stakeholder sign-off           | Pending                       | Olivia             | Blocked on submission email; draft below; sign-off block below                         |

## The items

### 1. Stakeholder owns everything — Pending (Olivia)

The stakeholder (Aaron) is invited as a top-level admin on the single
repository; there are no other cloud accounts in team hands (see item 2).
Commands already prepared (substitute Aaron's GitHub username):

```sh
# promote to admin (recommend now — survives grading, reversible):
gh api --method PUT repos/oleeveeuh/csci401-prebreak/collaborators/<AARON-GH-USERNAME> -f permission=admin
# verify after acceptance:
gh api repos/oleeveeuh/csci401-prebreak/collaborators/<AARON-GH-USERNAME> --jq .permissions
# full ownership transfer (run at course end if the course requires it):
gh api --method POST repos/oleeveeuh/csci401-prebreak/transfer -f new_owner=<AARON-GH-USERNAME>
```

Default branch is `main` (correct, easy to identify). Remaining action:
send the invite, record acceptance date here. The branch-protection
suggestion (make `CI / checks` required) is documented in Setup Guide §6
as an owner settings task.

### 2. Logins handed over safely — Done (no shared logins exist)

By design, there is no shared password, shared account, or shared
recovery path to transfer: repository access is per-GitHub-account
(Aaron's own 2FA and recovery stay his), the Langfuse seat model means
the stakeholder traces into **their own** project with their own
credentials (Setup Guide §3.1), and the policy that stakeholders never
receive `ANTHROPIC_API_KEY`, `LANGFUSE_SECRET_KEY`, or a team `.env` is
recorded in the Security notes (A.3) and Setup Guide §3.2. The
checklist's intent — recovery lands with the stakeholder, not the
students — is satisfied structurally rather than by a handover step.

### 3. Config template included — Done

`.env.example` is committed at the repo root; Setup Guide §3 documents
**every** variable with its purpose and when it is required. Real
secrets are not transferred at all — the stakeholder creates their own
keys (Anthropic console; Langfuse project) — so no secret passes
through the repo or email. Evidence: `docs/d7/pdf/Setup_and_Deployment_Guide.pdf`
§3, checked 2026-12-06.

### 4. Instructions proven to work — Verified 2026-12-06 (with caveat)

The documented sequence (Setup Guide §2 → §5) was executed **from a
fresh clone at tag `v1.0.0-d7`** on 2026-12-06; the full record is
verification-log entry 1 below, including tool versions and the
expected-output checks from the guide. Caveat, stated honestly: the run
was executed by an automated agent working at the repo owner's
direction, and the owner is a builder of this system. The guide's
stronger reading — a human who did not build the system follows the
guide — is planned as log entry 3 before submission; any teammate can
perform it by following Setup Guide §2–§5 on their own machine.

### 5. Live site works (basic check) — N/A; analog passed

There is no deployed site to smoke-test: Prebreak is a local CLI system
(System Overview §1, Setup Guide §7). The checklist's analog — "the
released artifact loads and its basic actions work" — is the release
smoke test, and it passed in the same fresh-clone run (log entry 1:
`verify:harness`, the test suite, `workspace:example`, and the Sanger
evaluation dry run all green at the tag).

### 6. "In case of trouble" guide — Pending

`Operations_Runbook.pdf`, index row 3, owner TBD. Material to assemble
it from is listed on the index page (diagnostics, retry/resume,
execution budget, evaluation runs, observability setup, and Backlog §4
for known incidents and workarounds).

### 7. Quick API/data guide — Pending

`API_and_Data_Reference.pdf`, index row 4, owner TBD. There is no HTTP
API; the entry points are the CLI commands (`lead:run`, `evaluation:run`,
`audit:run` and the demo scripts) and the data contracts are the Zod
schemas in `src/schemas/` (pointers on the index page).

### 8. How to run tests + gaps — Done

Testing_and_QA_Summary (PR #131) records what was tested, how, the
tools, the results, known flakes and platform gaps, and the exact local
and CI commands. No duplicate needed here.

### 9. To-do list with priorities — Done

Backlog_Known_Issues_Roadmap (PR #131) is the ranked, honest
done/not-done list with next steps. No duplicate needed here.

### 10. Changes documented + final tag — Done (2026-12-07)

`ChangeLog_and_Version_History.md` is current through PR #130 and the
handoff release is tagged and published
(`v1.0.0-d7`). PRs #133–#136 (lead live robustness) and the remaining
D7 document PRs landed **after** the tag, so per the index page's own
rule the submission commit was re-tagged as
[`v1.0.1-d7`](https://github.com/oleeveeuh/csci401-prebreak/releases/tag/v1.0.1-d7)
with a changelog entry; the release link in row 8 and this log
are updated. Owners: changelog — Rishi; tag + release — Olivia.
Recorded as verification-log entry 2.

### 11. Demo video saved and linked — Pending

`Team2_Project_D7_Demo.mp4` (index row 10): 4–8 minutes, voiceover,
1080p, structure context → what we built → end-to-end demo → what's
next and where docs live; no real secrets on screen, test data only.
The QuickStart already links the intended path, so the link goes live
when the file lands.

### 12. Expiry dates noted — Done (inventoried 2026-12-06)

| Credential / service                           | Holder           | Expiry                             | Rotation / impact                                                                                                                            |
| ---------------------------------------------- | ---------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub repository `oleeveeuh/csci401-prebreak` | Olivia (owner)   | None                               | Persist after the course; transfer command in item 1                                                                                         |
| Anthropic API key (team live runs)             | Olivia           | None (keys do not expire)          | Rotate via console per `docs/team-observability-setup.md` §7; spend ceilings are the team's own code, not a billing cap (Security notes A.7) |
| Langfuse cloud project (team)                  | Olivia           | None (free tier, no trial end)     | Stakeholder brings their own project (Setup Guide §3.1); per-developer key pairs revocable independently                                     |
| Live-run authorization files                   | per-run          | Single-use, date-stamped by design | Not credentials; a spent file cannot pay for another run                                                                                     |
| Sanger saved sources (4 git-ignored files)     | in repo manifest | URLs may rot                       | Manifest `sources.manifest.json` keeps URL + SHA-256; re-fetch and re-check                                                                  |
| Free trials, student credits, temporary tokens | —                | **None on record**                 | If any are introduced before submission, record them here with end dates                                                                     |

### 13. Stakeholder sign-off — Pending

Blocked on the submission email (draft below). The sign-off block at the
bottom of this document is what Aaron fills in; the checklist item
closes when his confirmation is recorded here.

## Verification log

Dated entries, newest intent last. "Operator" is who executed the run.

### Entry 1 — 2026-12-06: fresh-clone verification at `v1.0.0-d7`

- **Operator:** automated agent (Claude Code) at the repo owner's
  direction — see the caveat in item 4; a human non-builder pass is
  planned as entry 3.
- **Host:** macOS 26.6 on Apple Silicon; toolchain: Node v26.10.0,
  pnpm 11.7.0.
- **Checkout:** fresh `git clone`, then `git checkout v1.0.0-d7` — the
  exact path Setup Guide §2 documents. Commit:
  `b8d92a4d08b0d2978028543fdcae532b7244cc3e`.
- **Sequence and results** (every step green, exit code 0 overall):

  | Step (Setup Guide §)             | Result                                                                                                                                                                                                                                       |
  | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `pnpm install --frozen-lockfile` | OK (3.1 s — warm pnpm store; a cold machine should expect about a minute, native addons included)                                                                                                                                            |
  | `pnpm verify:harness` (§4)       | All checks PASS; final line `DeepSeek Harness verification passed`, as the guide specifies                                                                                                                                                   |
  | `pnpm test` (§4)                 | 2,414 tests across 140 files: **2,403 passed, 11 skipped, 0 failed**, 41 s                                                                                                                                                                   |
  | `pnpm build` (§4)                | OK                                                                                                                                                                                                                                           |
  | `pnpm workspace:example` (§5.1)  | Completed; the guide's expected tail is present (`skeleton run: completed`, `packet status: not-researched`, run-record path)                                                                                                                |
  | `pnpm evaluation:run` (§5.2)     | Dry run completed in `dry-run` mode: `modelRequests: 0` (no key read), 0 retries, 0 failures; claim-verification counts `{subjects: 16, verified: 7, unverifiable: 9}`; no Langfuse export with no keys configured — all as the guide states |

  Note on the test counts: the QA summary's full-gate run at this same
  code state reports 2,409 passed / 1 failed / 4 skipped. The difference
  is environment-dependent skips and the known load-sensitive flake
  (QA §5.1, Backlog issue #9) — this run had no failures and skipped
  more environment-bound tests. Both counts total 2,414.

### Entry 2 — 2026-12-07: release verification at the `v1.0.1-d7` code state

- **Operator:** automated agent (Claude Code) at the repo owner's
  direction — same caveat as entry 1; the human non-builder pass remains
  entry 3.
- **Host:** macOS 26.6 on Apple Silicon; toolchain: Node v26.10.0,
  pnpm 11.7.0.
- **Checkout:** a fresh clone fast-forwarded to `main`'s tip,
  `2e86e9f049a50779136cc32a90c4a206b6c9c012` — the code state
  `v1.0.1-d7` tags; the tag itself adds only this release's
  documentation commits on top.
- **Sequence and results** (every step green, exit code 0 overall):

  | Step (Setup Guide §)             | Result                                                                                            |
  | -------------------------------- | ------------------------------------------------------------------------------------------------- |
  | `pnpm install --frozen-lockfile` | OK (0.2 s — node_modules already in sync with the unchanged lockfile)                             |
  | `pnpm verify:harness` (§4)       | All checks PASS; final line `DeepSeek Harness verification passed`                                |
  | `pnpm build` (§4)                | OK                                                                                                |
  | `pnpm test` (§4)                 | 2,498 total across 146 files: **2,494 passed, 4 skipped, 0 failed**                               |
  | `pnpm workspace:example` (§5.1)  | Completed; run-record written under `tmp/example-workspaces/`                                     |
  | `pnpm evaluation:run` (§5.2)     | Dry run completed: 0 failures, no `failedFieldIds`, exit 0 (no budget controller in dry-run mode) |

  Note on ordering: this run executed `pnpm build` before `pnpm test`.
  The CLI subprocess tests (PB-069 dry run, PB-074 start) spawn `dist/`;
  against a stale `dist/` they fail, and with none they skip. Building
  first exercises them for real.

### Entry 3 — planned: human non-builder pass

A teammate who did not build the affected system follows Setup Guide
§2–§5 from scratch on their own machine and records the date, their
environment, and any correction the guide needed.

## Stakeholder sign-off

To be completed by Aaron (stakeholder):

| Statement                                                                                     | Confirmed (Y/N) | Date |
| --------------------------------------------------------------------------------------------- | --------------- | ---- |
| I have OWNER/ADMIN access to the repository and can accept/accept-ed the invitation           |                 |      |
| I can clone, install, build, and run the release smoke test using only the provided documents |                 |      |
| I have (or have created) the credentials I need, under my own control, with my own recovery   |                 |      |
| I know where every handoff document lives and where to ask questions                          |                 |      |
| I approve this handoff, or my requested edits are listed                                      |                 |      |

Name: ______________________ Signature: ______________________ Date: ____________

## Draft submission email (Send & Notify step)

> **To:** Aaron **Cc:** course mentor
> **Subject:** Prebreak — Deliverable 7 handoff package (approval requested within 48–72 h)
>
> Hi Aaron,
>
> Attached is the Deliverable 7 handoff package for Prebreak, the
> entitlement-research pipeline: all documentation (`docs/d7/` in the
> repo, PDFs included), the demo video, and the completed handoff
> checklist with verification log.
>
> - Repo: https://github.com/oleeveeuh/csci401-prebreak (release
>   `v1.0.0-d7`; a repository admin invitation is coming from
>   oleeveeuh — please accept it).
> - Start from `docs/d7/README_QuickStart.md`; the setup guide walks
>   install → verification → smoke test, including how to trace runs in
>   your own Langfuse project (no account of ours needed).
> - The final release tag will be re-pointed at the submission commit
>   and this email updated with the release link.
>
> Could you review and either approve or send requested edits within
> 48–72 hours? Prompt approval helps us finalize grades. Happy to walk
> through any of it live.
>
> Thanks,
> Team 2 — Olivia, Ian, Jin, Kamal, Rishi
