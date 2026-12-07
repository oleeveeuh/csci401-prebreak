# Security, Privacy, and Accessibility/UX Notes

CSCI 401 Fall 2026, Team 2 (Prebreak). Deliverable 7 handoff notes for course
staff and the sponsor team.

The engine is a command-line program. Claude-based research agents read public
web records about a site and produce cited findings. These notes describe what
the code does today. Each claim points to the file or doc that backs it.

---

## Part A: Security and privacy

### A.1 Outbound fetches

Every web request an agent makes goes through one guard,
`src/tools/guarded-fetch.ts`. The module states that no engine code may fetch
a URL any other way. The guard is described in `docs/tool-permissions.md`
("The research tools (PB-063)" and "Residual risks").

- **Public addresses only.** Only `http` and `https` are allowed. The hostname
  is resolved, and the request is refused (`private-address`) unless every
  address is a global, routable IP. Private, loopback, link-local, reserved,
  and IPv4-mapped private addresses are refused. Loopback can be enabled only
  by a test-only option (`allowLoopback`).
- **No credentials in URLs.** A URL with a username or password is refused
  (`disallowed-url`).
- **DNS rebinding.** Fixed in a code-review follow-up (PR #118). Before the
  fix, the address check and the actual connection did separate DNS lookups,
  so a hostile DNS server could pass the check with a public address and then
  connect the socket to a private one such as `127.0.0.1` or
  `169.254.169.254`. Now the guard opens the connection itself
  (`node:http`/`node:https`) with a checked lookup (`vettedLookup`). The
  socket's address passes the same check when it connects. TLS still
  verifies the certificate against the URL's hostname. A transport injected
  for tests (`fetchImpl`) does its own DNS and is not pinned.
- **Redirects.** Redirects are followed by hand, one hop at a time. Each hop
  is checked again. The guard refuses more than `maxRedirects` hops (default
  4), any `https` to `http` downgrade, and a `Location` header that does not
  parse.
- **Size and time limits.** If the reply is larger than the byte limit, the
  whole reply is refused (`too-large`); it is never cut short and passed on.
  The limit is checked against the declared `Content-Length` and against the
  bytes actually read, after gzip, deflate, or br decoding. Defaults: 2,000,000
  bytes and 15 s for `web_fetch` (`src/tools/web-fetch.ts`); 512,000 bytes
  and 15 s for `web_search` (`src/tools/web-search.ts`).
- **Content types.** Only a fixed list of types is accepted: `text/*`, JSON,
  XML, XHTML, and PDF. PDFs are handed over as bytes. Generic binary types
  (`application/octet-stream`, `binary/octet-stream`) are accepted only when
  the body really is a PDF. A body that begins with `%PDF-` is treated as a PDF
  whatever its label says. A body labelled `application/pdf` with no `%PDF-`
  header in its first 1,024 bytes is refused. Such a body is usually an error
  page or a login page (PR #127).
- **Saved before use.** The fetched bytes are saved to the workspace before
  the agent sees any of them (`research/captured/`, see
  `docs/workspace-lead.md` "Tools, capture, and citing"). Every refusal is
  written to `research/refused-fetches.json` before the agent is told about
  it (PB-076). If that write fails, the request fails too.

### A.2 Agent tool permissions and sandboxing

From `docs/tool-permissions.md`:

- Each agent role has an explicit list of allowed tools. Any tool not on the
  list is denied. This is enforced in application code where tools run
  (`HarnessRuntime.callTool`, plus checks in `run` and `launchSubagent`), not
  by instructions in prompts.
- Raw filesystem and shell tools (`write`, `edit`, `str_replace_editor`,
  `bash`) are given to no role in the default policy, the Workspace Lead
  included. Agents write only through typed tools that are limited to their
  own workspace area. The Lead itself has no web tools.
- The research tools (`read`, `web_search`, `web_fetch`) are read-only. `read`
  refuses absolute paths, `..` segments, and symlinks that point outside the
  task workspace.
- Every denied call is recorded in `audit/denials.jsonl`, and no agent role
  can write to that file. Denial records never contain credentials, document
  contents, prompts, or environment values. If the denial cannot be recorded,
  the call is still denied.
- Agent prompts tell the model to treat fetched text as untrusted evidence,
  never as instructions (for example `src/agents/site-parcel-researcher.ts`,
  `src/agents/case-scout.ts`).

CI isolation (`docs/ci.md`, "Sandbox isolation" and "Child processes"): tests
run on a fresh GitHub-hosted VM for each job. No repository secrets are used,
and `DEEPSEEK_API_KEY` is forced to an empty string. The repository token is
read-only and is not kept in `.git/config`. Tests make no model calls and
nothing runs `--live`. Some tests start the harness CLI as a child process
with a 120 s timeout.

### A.3 Secrets

- Keys are supplied only through environment variables or a local `.env`
  file. `.env.example` lists them with no values: `ANTHROPIC_API_KEY`,
  `DEEPSEEK_API_KEY`, and the optional `LANGFUSE_PUBLIC_KEY` /
  `LANGFUSE_SECRET_KEY`.
- `.gitignore` excludes `.env` and `.env.*` (except `.env.example`). It also
  excludes the spend authorization files (`authorization*.json`), the smoke-test
  attempt and receipt files, `workspaces/`, and `tmp/`. We checked that
  `.env` is not tracked by git.
- Each teammate creates their own Anthropic key, and Langfuse key pairs can be
  revoked one at a time. Keys must never go into an issue, PR, chat,
  screenshot, or committed file. Stakeholders should never receive the keys
  or a team `.env`. Rotation steps are listed
  (`docs/team-observability-setup.md`, sections 2, 6, 7).
- The Claude adapter checks that a key is present without any network
  request, and it must never log the key or the provider's error bodies
  (`docs/claude-integration.md`, "Execution and permission boundary").
  Model-call failures are reported only as a fixed code. The thrown error
  text is never passed on, because it could contain credentials or paths
  (`safeFailure` in `src/orchestration/model-call-observer.ts`).
- Dry runs (`lead:run --dry-run`, `evaluation:run` without `--live`) read no
  key and send no model requests.

### A.4 Cost controls

Spending limits also act as a safety control, because a runaway agent loop
stops when the money or request count runs out.

- **Run budget.** Every run has six hard limits: research rounds, delegation
  depth (always 1), tokens, tool calls, elapsed time, and estimated USD
  (`docs/execution-budget.md`, enforced by `BudgetController` in
  `src/orchestration/budget-controller.ts`).
- **Authorization file.** A live `lead:run` needs an authorization
  file: `ceilingUsd` (at most $5), `maxRequests` (at most 240; 160 before PB-068), who authorized
  it, and the date. It is valid only on its own date
  (`docs/workspace-lead.md`, "The authorization").
- **Reservations.** Before each request is sent, its estimated cost is
  reserved against what is left. If it does not fit, the request is refused.
  After the reply, the reservation is replaced by the measured cost. If the
  provider reports no usage, the reservation is kept. Unknown usage is never
  counted as zero (`docs/claude-integration.md`, "Cost control" and "Run
  budget"). Each launch has its own caps: 7 turns, 12 tool calls, $0.50, and
  120 s (5 turns and 8 tool calls before PB-068).
- **One drive per workspace.** `lead:run` writes an attempt marker
  (`research/lead-attempt.json`) before it starts. If the marker already
  exists, the run is refused (`writeAttemptMarker` in
  `src/orchestration/lead-run.ts`). The Claude smoke test uses a similar
  guard (`.claude-smoke-attempt.json`).

### A.5 Redaction

- Diagnostic events carry IDs, hashes, byte counts, statuses, tool names, and
  short messages. They never carry credentials, URLs or headers that contain
  credentials, environment values, absolute filesystem paths, full prompts or
  model replies, or stack traces (`src/schemas/diagnostics.ts`;
  `docs/diagnostics.md`, "Redaction policy").
- `redactAbsolutePaths` (`src/orchestration/diagnostics.ts`) replaces the
  workspace's absolute path with `<workspace>`, because the path can reveal a
  username. PB-054 (PR #86) extended this to Windows paths written in any
  form: either slash, doubled backslashes from JSON, any letter case, and
  `\\server\share` network paths. The release gate's leak check uses the same
  matching (`docs/deliverable-6.md`, section 15).

### A.6 Data handling

- **Inputs are public records.** The evaluation case's saved sources are
  public records. Each entry in its manifest lists the URL, retrieval time,
  SHA-256, publisher, and licence (`docs/evaluation-run.md`). Files that
  cannot be committed because of their licence or size are listed in
  `.gitignore` and are identified only by URL and hash.
- **The consultant reference report is private.** The Sanger reference is
  transcribed from the sponsor's private consulting report and is never
  committed. It must be kept outside the repository or under the gitignored
  `tmp/` directory (`docs/evaluation-run.md`;
  `docs/team-observability-setup.md`, section 5).
- **What a workspace holds.** A workspace holds the request exactly as
  supplied, the document manifest, the plan, coverage, captured source bytes,
  evidence, verification records, and `output/research-result-<sha256>.json`
  (`docs/stakeholder-workspace.md`, `docs/evidence-store.md`,
  `docs/research-result-export.md`). Folder names are derived from a hash of
  the task ID, so text from the caller never becomes a filesystem path.
  Existing workspaces are never overwritten. Workspaces stay on the local
  machine and are gitignored (`workspaces/`).
- **Langfuse traces are optional.** Traces are sent only when both Langfuse
  keys are set, and a dry run exports nothing. A live run sends run metadata:
  launches, turns, tool calls with their permission outcome, reviews,
  checkpoints, and measured token usage. Prompt and reply text is not sent
  unless `LANGFUSE_CAPTURE_CONTENT=true` is set. Even then, only the
  support-review prompts and replies are sent, path-redacted and bounded;
  launch turns stay metadata-only (`docs/workspace-lead.md`, "Tracing";
  `.env.example`). Public trace links should be used only for traces meant to
  be public (`docs/team-observability-setup.md`, section 6).

### A.7 Known security limitations

- **Our dollar limits are not a provider-side cap.** The ceilings are
  estimates enforced by our own code. They do not limit other people using
  the same key, and they are not a billing cap at Anthropic
  (`docs/claude-integration.md`).
- **Shared budget.** Runtimes that share one run budget do not see each
  other's requests that are still in flight (`docs/claude-integration.md`,
  "Run budget").
- **The generic cost limit cannot trigger yet.** `maxEstimatedCostUsd` only
  counts cost that callers report, and the harness reports none. The Claude
  adapter path does record measured cost (`docs/execution-budget.md`,
  `docs/diagnostics.md`).
- **The attempt-marker guards are local files.** Deleting them or using
  another checkout bypasses them (`docs/claude-integration.md`).
- **Harness-native tools are not checked per call.** Inside a live DeepSeek
  harness session, application code cannot check each call to `bash`,
  `write`, and similar tools. Those sessions rely on the session gate and the
  harness's workspace-wide sandbox. No default policy grants these tools
  (`docs/tool-permissions.md`, "Residual risks").
- **The role is supplied by the caller.** The runtime enforces which tools a
  role may use, but it does not verify which component claims that role.
- **Prompt-injection defense rests on two things.** Prompts tell the model to
  treat fetched text as untrusted, and the tool set is small and read-only.
  We did not find a separate content filter.
- **CI network is not isolated.** CI does not enforce that the checks run
  without network access (`docs/ci.md`).

---

## Part B: Accessibility and UX

### B.1 How users interact

There is no graphical interface. Users run npm scripts from a terminal after
`pnpm install` and `npm run build` (`package.json`):

| Command                  | Purpose                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| `npm run lead:run`       | Research a workspace or a request file. `--dry-run` shows the plan and the maximum cost without spending. |
| `npm run lead:supply`    | Add a document a person saved by hand, for a source that refused the scripted download.                   |
| `npm run lead:follow-up` | Research only the fields that were waiting on such a document, under a new authorization.                 |
| `npm run evaluation:run` | Run the Sanger evaluation case. It is a dry run unless `--live` is given.                                 |

Running a command with missing arguments prints a one-line `usage:` message
and exits with code 2 (`scripts/run-lead-research.mjs`,
`scripts/lead-supply-document.mjs`, `scripts/run-lead-follow-up.mjs`).

### B.2 Readable outputs

- Results are JSON files. The research result is saved as
  `output/research-result-<sha256>.json` and contains `summary`,
  `dossierPatches`, `attemptedFieldIds`, `remainingFieldIds`, and
  `supportingPaths` (`docs/research-result-export.md`).
- Every finding has a status that says what kind of answer it is:
  `evidenced`, `derived`, `conflicting`, `not-found`, `unavailable`,
  `not-applicable`, or `requires-document`. A value must cite at least one
  source. A conflict lists each candidate with its own sources and does not
  pick one (`docs/findings-and-catalog.md`). Each citation points to the saved
  copy of the page and a line number in it (`docs/workspace-lead.md`).
- The summary lists every field that was not finished, with the reason. For
  example: "the run budget ran out before this field was completed".
- `research/lead-receipt.json` records what the run spent (requests, tool
  calls, tokens, estimated cost, time) and why it stopped.
- The terminal output is plain text with no color codes. We found ANSI color
  only in a demo script (`scripts/demo-observability.mjs`). Messages
  therefore do not rely on color.

### B.3 Clear stop reasons

A `lead:run` ends with one of four outcomes, which are printed and saved in
the receipt (`docs/workspace-lead.md`, "What stops a run"):

| Outcome            | Meaning                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `finished`         | Every step is done or dropped.                                                                               |
| `budget-exhausted` | The request cap, cost ceiling, round limit, or time limit was reached. Fields that compiled are still saved. |
| `interrupted`      | The user pressed Ctrl+C. The run stops between steps, and a second Ctrl+C exits at once without a receipt.   |
| `failed`           | A configuration or write error. Configuration errors are caught before anything is spent where possible.     |

The exit code is 0 for `finished` and 1 for any other outcome. When a source
blocks the scripted download (for example HTTP 403), the field is marked as
waiting on a document. Its message names the URL and the next step: "waiting
on a document: <url> was refused by its source (http-error 403); supply the
document by hand, then run the follow-up pass". Other errors are specific and
say whether anything happened, for example "a live run needs
ANTHROPIC_API_KEY in the environment or .env; nothing was run" and the
authorization-date mismatch message (`scripts/run-lead-research.mjs`).

### B.4 Resuming a stopped run

The Lead saves its plan, coverage, and run ledger after each step, so a run
can continue where it stopped without redoing finished fields
(`docs/retry-resume.md`; `docs/workspace-lead.md`, "Resuming a stopped run").
On the command line, the follow-up pass (`lead:supply`, then `lead:follow-up`)
is how a person continues fields waiting on a document. `lead:run` itself
refuses a second drive of the same workspace because of the attempt marker
(section A.4). A general resume, and retrying a single field
(`retryField`), are available only as TypeScript functions for now, not as
npm scripts.

### B.5 Limitations

- No graphical interface. Using the tool requires a terminal, Node.js 22.19
  or later, and the ability to edit JSON request and authorization files.
- English only. We found no translation or localization support. Messages,
  docs, and output text are in English.
- The output is structured JSON for software and technical readers, not a
  formatted report. JSON is plain text, so a screen reader can read it, but
  long nested files are hard to navigate by ear. We have not tested the tool
  with assistive technology.
- Scanned PDFs with no text layer cannot be read, because no OCR engine ships
  with the repository. The tools report this when it happens.
