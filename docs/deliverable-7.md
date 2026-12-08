# Prebreak — Deliverable 7: Final Handoff

Team 2 · Olivia Liau, Ian Gravallese, Jin Yang, Kamal Nallandighal, Rishi Sujit · CSCI 401 Fall 2026 · Project 2

> Shared submission page. Every D7 document is listed below. To add yours:
>
> 1. Put the source (Markdown or the doc you wrote it in) in `docs/d7/`, and
>    the exported PDF in `docs/d7/pdf/`, using the exact file name in the
>    table.
> 2. In the same PR, change your row's status to **Done**, link the PDF, and
>    put your name in the Owner column.
> 3. Open a PR against `main`. Docs-only PRs are merged once CI passes.
>
> To render Markdown to PDF the same way as the existing files, open the
> Markdown in any viewer and print to PDF. Matching styling is not required.

## Status

| #   | Document                                    | Covers                                                                                                                               | Owner  | Status      | File                                                                                                                              |
| --- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------ | ----------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 1   | System_Overview_and_Architecture.pdf        | Problem and audience; features delivered; architecture and data flow diagrams; key design choices; known limits                      | Olivia | Done        | [PDF](d7/pdf/System_Overview_and_Architecture.pdf) · [source](d7/System_Overview_and_Architecture.md)                             |
| 2   | Setup_and_Deployment_Guide.pdf              | Prerequisites; `.env.example` (every variable); local run; data and seed setup; third-party setup; CI/CD; smoke test                 | Olivia | Done        | [PDF](d7/pdf/Setup_and_Deployment_Guide.pdf) · [source](d7/Setup_and_Deployment_Guide.md)                                         |
| 3   | Operations_Runbook.pdf                      | Monitoring and logs; common incidents and fixes; backups and restore; key rotation; scaling; scheduled tasks; post-handoff ownership | Kamal  | Done        | [PDF](d7/pdf/Operations_Runbook.pdf) · [source](d7/Operations_Runbook.md)                                                         |
| 4   | API_and_Data_Reference.pdf                  | Entry points (CLI commands); errors; schema/ERD; seed and test data                                                                  | Kamal  | Done        | [PDF](d7/pdf/API_and_Data_Reference.pdf) · [source](d7/API_and_Data_Reference.md)                                                 |
| 5   | Testing_and_QA_Summary.pdf                  | What was tested, how, tools, results, how to run tests locally and in CI                                                             | Rishi  | Done        | [PDF](d7/pdf/Testing_and_QA_Summary.pdf) · [source](d7/Testing_and_QA_Summary.md)                                                 |
| 6   | Security/Privacy and Accessibility/UX notes | Short notes on both                                                                                                                  | Rishi  | Done        | [PDF](d7/pdf/Security_Privacy_and_Accessibility_UX_Notes.pdf) · [source](d7/Security_Privacy_and_Accessibility_UX_Notes.md)       |
| 7   | Backlog_Known_Issues_Roadmap.pdf            | What is done and not done; known issues; prioritized next steps                                                                      | Rishi  | Done        | [PDF](d7/pdf/Backlog_Known_Issues_Roadmap.pdf) · [source](d7/Backlog_Known_Issues_Roadmap.md)                                     |
| 8   | ChangeLog_and_Version_History.md            | Version history D3–D7; final release tagged `v1.0.0-d7`                                                                              | Rishi  | Done        | [Markdown](d7/ChangeLog_and_Version_History.md) · [release](https://github.com/oleeveeuh/csci401-prebreak/releases/tag/v1.0.0-d7) |
| 9   | README_QuickStart.md                        | Purpose; live URL (none — local CLI); stack in one line; 5-step local run; 5-step release; links to every other document             | Olivia | Done        | [Markdown](d7/README_QuickStart.md)                                                                                               |
| 10  | Team2_Project_D7_Demo.mp4                   | Final demo video (4–8 min, voiceover, 1080p): context → what we built → end-to-end demo → what's next and where docs live            | _TBD_  | To do       | —                                                                                                                                 |
| 11  | Handoff_Checklist_and_Verification_Log.pdf  | The D7 handoff checklist completed and dated: repo access, 2FA, secrets handoff, smoke test, expiry dates, stakeholder sign-off      | Olivia | In progress | [PDF](d7/pdf/Handoff_Checklist_and_Verification_Log.pdf) · [source](d7/Handoff_Checklist_and_Verification_Log.md)                 |
| 12  | Handoff_Package.md                          | What is handed over: code, access, accounts, secrets and configuration, data, expiry dates, open items                               | Ian    | Done        | [Markdown](d7/Handoff_Package.md)                                                                                                 |

## Paid Lead run results (PB-068, December 6)

The Lead command (`lead:run`) made its first paid runs on the Sanger site
request (`examples/lead/sanger-site-no-documents/`: 22 site fields, no
documents supplied). **Runs 12 and 13, on the final code, are the result to
report:**

- Each run published 9 values, all verified against the page they were read
  from: APN, state, boundary, zoning code and name, front and side setbacks,
  max height, and flood zone. The 8 that the consultant-report reference
  has all agree, and no published value is wrong.
- Fields without a verified value are either held with the reviewer's
  reason or given an explicit status (`not-found`, `not-applicable`, or
  `requires-document`) with notes: 16 and 15 of the 22 fields were
  answered.
- $2.00 and $2.24 measured cost, within the $5 / 240-request authorization.
- Before `main`'s verified-only rule was merged, run 8 answered 21 of 22
  fields with 12 of 14 values agreeing, but published 2 wrong values.

The fixes are on the branch `fix/lead-reply-packet`. Rows 5, 7, and 8 were
updated with these results: the QA summary section 3.5, the backlog's
section 3a (every run, its cost, and what it showed), and the changelog's
1.0.1 entry. Their PDFs were re-exported with the same content.

## Demo video

[`d7/Demo_Walkthrough.md`](d7/Demo_Walkthrough.md) is the script for the
demo: setup, the dry-run and live-run commands, what to show in the result,
what to expect, and what to do if a live run fails.

## Assembling rows 1–4

Most of rows 1–4 can be assembled from docs already in the repo:

- **System overview:** `README.md`, `docs/architecture.md`, `docs/adr/0001-output-contract.md`, the D3–D6 write-ups (`docs/deliverable-*.md`), `docs/workspace-lead.md`.
- **Setup and deployment:** `.env.example`, `README.md`, `docs/ci.md`, `docs/claude-integration.md`, `docs/team-observability-setup.md`, `package.json` scripts.
- **Operations runbook:** `docs/diagnostics.md`, `docs/retry-resume.md`, `docs/execution-budget.md`, `docs/evaluation-run.md`, `docs/team-observability-setup.md`; the known issues in `docs/d7/Backlog_Known_Issues_Roadmap.md` §4.
- **API and data reference:** there is no HTTP API. The entry points are the `lead:*`, `evaluation:run` and `audit:run` scripts, and the data contracts are the zod schemas in `src/schemas/`. See also `docs/input-contract.md`, `docs/findings-and-catalog.md`, `docs/research-result-export.md`, `docs/evidence-store.md`.

## Before submitting

- [ ] Rows 1–4 are done and linked; rows 10–11 (demo video, handoff checklist) are produced and linked.
- [x] Owner credits in `docs/d7/Backlog_Known_Issues_Roadmap.md` §2 checked against PR openers, commit authors, and the D3–D6 write-ups (December 7); all match. Tell Rishi if yours is wrong.
- [x] Every PDF opens and its file name matches the table (all 8 render; every link on this page resolves; December 7).
- [ ] The demo video is recorded and linked from `README.md`.
- [x] The PDFs for rows 5–7 are re-exported after the PB-068 updates.
- [x] The changelog has a `1.0.1` entry covering everything after `v1.0.0-d7`; the final commit is tagged `v1.0.1-d7`.
