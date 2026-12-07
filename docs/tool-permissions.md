# PB-015: role-specific tool permissions

Every agent role gets an explicit allowlist. Anything unlisted is denied by
default, the denial is recorded, and a denied call never reaches the tool
implementation. Enforcement lives in application-owned code at the actual
tool-execution boundary (`HarnessRuntime.callTool`, plus the session gates in
`run` and `launchSubagent`) — not in prompts or documentation.

Built on the PB-012 harness-independent adapter: everything here programs
against `HarnessRuntime` ([src/harness/types.ts](../src/harness/types.ts)) and
extends — never replaces — the existing role-policy module
([src/harness/tool-permissions.ts](../src/harness/tool-permissions.ts)).

## Roles and role categories

**Concrete role IDs** are the policy keys. **Categories** group concrete roles
for shared rules (read-only enforcement, ownership vocabulary). "Specialist"
and "Case Scout" are categories, not role IDs — a session never runs as
`specialist`; it runs as a concrete role such as `analyst`.

| Category         | Concrete role IDs today                                                                                                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace-lead` | `workspace-lead`                                                                                                                                                                              |
| `specialist`     | `analyst`, `document-researcher` (PB-035), `site-parcel-researcher` (PB-031), `land-use-researcher` (PB-032), `physical-services-researcher` (PB-034), `planning-history-researcher` (PB-036) |
| `case-scout`     | `zoning-scout`, `document-scout`                                                                                                                                                              |
| `audit`          | `audit`                                                                                                                                                                                       |
| `verification`   | `verification`                                                                                                                                                                                |

Unknown roles receive no tools: the gate denies them with reason
`role-unknown` before any session starts.

## Tool mutability classes

Every tool carries exactly one class
(`TOOL_MUTABILITY_CLASSES` in [src/harness/types.ts](../src/harness/types.ts)):

| Class               | Meaning                                        | Examples                                                                     |
| ------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------- |
| `read-only`         | Inspects state, never writes                   | `read`, `web_search`, `web_fetch`, `inspect_workspace`                       |
| `task-scoped-write` | Writes inside one owned area                   | `write_research_packet`, `write_scout_findings`, `write_verification_record` |
| `canonical-write`   | Writes the evidence ledger or final output     | none role-facing — owned by deterministic services                           |
| `planning-write`    | Mutates planning state                         | plan writers (future tickets)                                                |
| `control`           | Agent/session control                          | `subagent`, `todo_write`                                                     |
| `administrative`    | Raw filesystem, shell, process/profile changes | `write`, `edit`, `str_replace_editor`, `bash`                                |

A tool without a valid class fails registration
(`PrebreakToolRegistry`), and an unclassifiable tool name is denied as
`tool-unknown` at check time.

## The role × tool matrix

A = allowed; everything else is denied by default. This table is pinned by
`tests/harness/tool-permissions.test.ts` — a policy edit that drifts from it
fails the suite.

| Tool                                                 | Class             | Lead | Specialist (`analyst`) | Document researcher (`document-researcher`) | Site-parcel researcher (`site-parcel-researcher`) | Land-use researcher (`land-use-researcher`) | Physical-services researcher (`physical-services-researcher`) | Planning-history researcher (`planning-history-researcher`) | Case Scouts (`zoning-scout`, `document-scout`) | Audit | Verification |
| ---------------------------------------------------- | ----------------- | ---- | ---------------------- | ------------------------------------------- | ------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------- | ----- | ------------ |
| `read`                                               | read-only         | A    | A                      | A                                           | A                                                 | A                                           | A                                                             | A                                                           | A                                              | A     | A            |
| `inspect_workspace`                                  | read-only         | A    | —                      | —                                           | —                                                 | —                                           | —                                                             | —                                                           | —                                              | A     | A            |
| `web_search`                                         | read-only         | —    | —                      | —                                           | —                                                 | —                                           | —                                                             | —                                                           | A                                              | —     | —            |
| `web_fetch`                                          | read-only         | —    | —                      | —                                           | —                                                 | —                                           | —                                                             | —                                                           | A                                              | —     | —            |
| `todo_write`                                         | control           | A    | —                      | —                                           | —                                                 | —                                           | —                                                             | —                                                           | —                                              | —     | —            |
| `subagent`                                           | control           | A    | —                      | —                                           | —                                                 | —                                           | —                                                             | —                                                           | —                                              | —     | —            |
| `write_research_packet`                              | task-scoped-write | A    | A                      | —                                           | —                                                 | —                                           | —                                                             | —                                                           | —                                              | —     | —            |
| `write_scout_findings`                               | task-scoped-write | —    | —                      | —                                           | —                                                 | —                                           | —                                                             | —                                                           | A                                              | —     | —            |
| `write_verification_record`                          | task-scoped-write | —    | —                      | —                                           | —                                                 | —                                           | —                                                             | —                                                           | —                                              | —     | A            |
| `write`, `edit`, `str_replace_editor`, `bash`        | administrative    | —    | —                      | —                                           | —                                                 | —                                           | —                                                             | —                                                           | —                                              | —     | —            |
| `subagent_fork`, `send_message`, `ask_user_question` | control           | —    | —                      | —                                           | —                                                 | —                                           | —                                                             | —                                                           | —                                              | —     | —            |
| (any canonical-write tool)                           | canonical-write   | —    | —                      | —                                           | —                                                 | —                                           | —                                                             | —                                                           | —                                              | —     | —            |

Design decisions behind the matrix:

- **Raw filesystem and shell tools are granted to no role, including the
  Lead.** The harness sandbox is workspace-wide — it cannot distinguish an
  allowed write to `research/` from a forbidden write to `evidence/` — so
  every agent-facing write goes through a typed, area-constrained tool
  instead. `parseRoleToolPolicies` rejects any non-lead policy that holds
  them, and the default table does not grant them to the Lead either. They
  remain defined and classified for explicitly constructed custom policies.
- **The Lead has no web tools.** Research is delegated; the Lead plans,
  collects, validates, and promotes.
- **The PB-035 document-researcher holds exactly `read`.** It interprets the
  assignment's hash-bound artifacts inside the workspace and returns its
  result as the structured session reply; the orchestration around it owns
  every write path (result publication, the PB-021 evidence append, and any
  PB-019 preparation). It is pointed at specific documents and requested
  field IDs per assignment, and its result is cross-checked against those
  assignments before anything is stored ([document-research.md](document-research.md)).
- **The PB-031 site-parcel-researcher holds exactly `read`, for the same
  reason.** It interprets the verified PB-024 subject-location and PB-025
  parcel-assessor artifacts plus the saved request subject, and returns its
  result as the structured session reply; the orchestration around it owns
  every write path ([site-parcel-research.md](site-parcel-research.md)).
- **The PB-032 land-use-researcher holds exactly `read`, and its assignment
  request narrows that to no tools.** The caller supplies the lookup evidence
  inline, so the specialist reads nothing from the workspace and returns its
  packet as the structured session reply ([land-use-agent.md](land-use-agent.md)).
- **The PB-034 physical-services-researcher holds exactly `read`, and its
  assignment request narrows that to no tools.** The caller supplies PB-027's
  outcome for one field inline (evidence, searches, holding sources, and
  requested documents), so the specialist reads nothing from the workspace
  and returns its packet as the structured session reply
  ([physical-services-agent.md](physical-services-agent.md)).
- **The PB-036 planning-history-researcher also holds exactly `read`.** It
  interprets the verified PB-030 artifact, including the comparable projects
  PB-030 kept aside for it, and returns one structured reply. The parent
  validates outcomes, provenance, conflicts, and comparable relevance before
  publishing a content-addressed result or preparing the explicit PB-021
  handoff ([planning-history-research.md](planning-history-research.md)).
- **Audit is fully read-only**, and the gate enforces the category rule even
  against a hand-built table that allowlists a mutating tool
  (`read-only-role`).
- **Canonical-write tools are ungrantable.** `PermissionPolicy.check` refuses
  them for every role — promotion happens through deterministic application
  services, never through a model-directed tool.
- **Delegation:** only the Lead holds `subagent`, only at depth 1, and a
  child may never itself be `workspace-lead`. A child's requested
  `toolAllowlist` may narrow, never exceed, its role's policy allowlist.
- **PB-037 narrows scouts per assignment.** Each case-scout launch carries
  an explicit assignment allowlist ([case-scouts.md](case-scouts.md)) that
  must narrow the role row above — the runner validates it with the same
  `PermissionPolicy` and the delegation gate re-checks it at the launch
  boundary, so a `zoning-scout` may run one assignment with
  `read, web_search` and another with `read, web_fetch, write_scout_findings`
  without any policy-table change. Delegation, raw, and canonical-write
  tools are never configurable for a scout.

## Workspace-area ownership

| Area            | Reads                               | Working writes                                                                                                                        | Canonical writes                                 |
| --------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `inputs/`       | all roles                           | none — immutable after initialization                                                                                                 | none (initializer only)                          |
| `coverage/`     | all roles                           | none — read-only snapshot                                                                                                             | none (catalog service, future)                   |
| `plan/`         | all roles                           | Workspace Lead (orchestration; typed plan writers are future work)                                                                    | —                                                |
| `research/`     | all roles                           | Specialists (`research/packets/` via `write_research_packet`), Scouts (`research/scouts/` via `write_scout_findings`), Lead (collect) | —                                                |
| `verification/` | all roles                           | Verification only (`write_verification_record`)                                                                                       | —                                                |
| `evidence/`     | all roles                           | none — no role holds a writer                                                                                                         | deterministic evidence services (future ticket)  |
| `output/`       | all roles                           | none — no role holds a writer                                                                                                         | deterministic output compilation (future ticket) |
| `audit/`        | all roles (Audit's primary reading) | none — written by orchestration and the denial recorder                                                                               | —                                                |

### Canonical promotion flow

1. A Specialist returns a `ResearchPacket` (structured session result) and/or
   persists it with `write_research_packet` under `research/packets/`.
2. The Workspace Lead validates it with `parseResearchPacket`.
3. The Lead triggers the deterministic evidence service (in-process, future
   ticket) — adoption into `evidence/*.jsonl` is never a model decision.
4. Verification reads candidates and evidence, re-runs derivations, and
   records its advisory verdict under `verification/`.
5. Deterministic compilation (future ticket) builds `output/` from verified
   evidence only.

Specialists and Scouts never hold canonical-write access at any step.

## Enforcement architecture

Three layers, all application-owned:

1. **Policy validation** (`parseRoleToolPolicies`): explicit allowlists, one
   row per role, a Lead row required, no non-lead delegation tools, no
   non-lead raw filesystem/shell tools.
2. **Decision engine** (`PermissionPolicy.check`), in fail-closed order:
   `role-unknown` → `policy-missing` → `tool-unknown` → canonical-write
   refusal → `tool-not-allowlisted` → `read-only-role` →
   `delegation-not-permitted`.
3. **Execution boundary** (both runtimes, sharing
   `RuntimePermissionController`):
   - `run()` refuses an unknown or policy-less role before starting a session,
   - `launchSubagent()` enforces depth 1, the child-role gates, and the
     narrow-only allowlist rule before starting the child session,
   - `callTool()` re-checks permission immediately before
     `TypedTool.execute` — a denied call never reaches the handler,
   - every denial is appended to the runtime's in-memory log
     (`runtime.denials`) and mirrored to the configured recorder.

Both `MockHarnessRuntime` and `DeepSeekHarnessRuntime` run the same
controller, and the same test suite proves their behavior is identical —
without credentials or model calls.

## Denial records

One structured record per denied call
(`ToolDenialRecordSchema` in [src/harness/denial-recorder.ts](../src/harness/denial-recorder.ts)):

| Field        | Content                                                                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recordedAt` | ISO-8601 timestamp                                                                                                                                                          |
| `taskId`     | task identity from `runtime.start({ taskId })`, if known                                                                                                                    |
| `sessionId`  | the session, when one exists (session-start denials record `null`)                                                                                                          |
| `role`       | as presented, even when unknown                                                                                                                                             |
| `tool`       | as presented, even when unknown                                                                                                                                             |
| `category`   | the tool's mutability class, or `unknown`                                                                                                                                   |
| `reason`     | one of `role-unknown`, `policy-missing`, `tool-unknown`, `tool-not-allowlisted`, `area-outside-scope`, `read-only-role`, `delegation-not-permitted`, `recorder-unavailable` |
| `outcome`    | always `denied`                                                                                                                                                             |

Records never contain credentials, document contents, prompts, unrestricted
tool arguments, or environment values. `JsonlFileDenialRecorder` appends one
JSON line per denial — conventionally `audit/denials.jsonl`, which no model
role can write; it creates the parent directory on first record, because the
`stakeholder-research-1` layout (PB-010) does not include an `audit/`
directory while the legacy format does. If the recorder itself fails, the
denial still stands and the failure surfaces as `PermissionDeniedError` with
reason `recorder-unavailable`; nothing proceeds unrecorded.

## Fail-closed guarantees

| Condition                                    | Behavior                                                                                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Role unknown                                 | denied (`role-unknown`), no tools                                                                                                         |
| Tool unknown                                 | denied (`tool-unknown`)                                                                                                                   |
| Role has no policy                           | denied (`policy-missing`)                                                                                                                 |
| Tool registered but absent from every policy | denied (`tool-not-allowlisted`) until a policy grants it                                                                                  |
| Tool lacks a mutability class                | registration fails; if built dynamically, denied as `tool-unknown`                                                                        |
| Target area outside the role's ownership     | the typed writers refuse it (`invalid-filename` / `exists` / `io`); the gate adds `tool-not-allowlisted` for tools the role does not hold |
| Denial recording fails                       | the call stays denied; `recorder-unavailable` is raised                                                                                   |

## The research tools (PB-063)

Three policy-listed read-only tools are implemented in application code
(`src/tools/`) and are model-callable through PB-062's bounded Claude tool
loop, under every gate above:

- **`read`** — one text file from the task's own workspace
  ([read-workspace.ts](../src/tools/read-workspace.ts)). Workspace-relative
  paths only: absolute paths, `..` segments, and symlinks that escape the
  workspace are refused, as are directories and binary content, and a file
  over the size cap is refused rather than truncated.
- **`web_search`** — one public search endpoint
  ([web-search.ts](../src/tools/web-search.ts)). Decision recorded on
  PB-063: application-owned, NOT the provider's server-side web_search
  (evaluated 2026-11-21 at $10 per 1,000 searches plus tokens for
  search-generated content — fees that are not token-priced would need new
  price-table entries and cost accounting, and a server-side reply's content
  never passes through this process, so it could not be captured for
  PB-064). The endpoint is injectable; the default needs no key.
  Result links are the target URLs `web_fetch` can fetch: DuckDuckGo's
  `//duckduckgo.com/l/?uddg=<encoded>` redirects are decoded, protocol-
  relative and relative links resolved against the results page, and ad
  (`/y.js`) and non-http(s) links dropped. A results page that is a bot
  challenge is refused as `search-blocked`, and an empty page as
  `parse-failed`, rather than reported as zero results; both are recorded
  like any refusal. A results page is saved apart from citable sources
  (`research/captured-search/`) and does not count toward the source cap.
- **`web_fetch`** — one public HTTP(S) page or file
  ([web-fetch.ts](../src/tools/web-fetch.ts)), through the shared guard in
  [guarded-fetch.ts](../src/tools/guarded-fetch.ts): public addresses only
  (DNS-resolved hops included), no URL credentials, manual redirects
  re-checked per hop (limit, no https→http downgrade), a closed
  content-type allowlist with PDF as bytes, and a hard byte limit an
  oversized reply cannot pass. A PDF is recognised by its bytes as well as
  its label: a body that opens with `%PDF-` (after at most a UTF-8 BOM and
  whitespace) is handled, captured, and extracted as `application/pdf` even
  when the server labelled it `text/*` or JSON/XML; `application/octet-stream`
  and `binary/octet-stream` are accepted only for such a body; and a body
  labelled `application/pdf` with no `%PDF-` header in its first 1024 bytes
  (typically an error or login page) is refused as `disallowed-content-type`
  and never captured. The `contentType` reported and recorded is the type
  the bytes were handled as.

Every fetched byte goes to the injected capture sink **before** any content
is returned, so the model never sees content that was not captured for
PB-064's source capture; a capture-sink failure fails the request.

PB-069: `read` and `web_fetch` reply with **one bounded window** of the text
([text-window.ts](../src/tools/text-window.ts)), never the whole file or
page, because every reply stays in a conversation capped at 32,768 bytes.
The window's lines are numbered as extraction numbers them (`<n>` then a
TAB), so a line shown is the `line:<n>` locator claim verification resolves.
An HTML page is shown as its readable text, not its markup
([html-text.ts](../src/documents/html-text.ts): head, scripts, styles and
comments dropped, blocks as lines, entities decoded, whitespace collapsed,
blank lines dropped), by the same rule extraction segments it with; the
captured bytes are stored unchanged.
The reply's `window` gives the total lines and bytes and `next` (the
`startLine`/`startChar` for the next window, or null at the end); `read`
takes `startLine`, `startChar`, and `find` (jump to the first line containing
a phrase, with `matchLines` listing others). `find` is case-insensitive and
matches within one line; a phrase found only across a line break is reported
as such, not as a match. When `find` reports a match, the window shows the
matched line: context lines before it are dropped before the match is, and a
match inside a line longer than the window is shown by starting the window
inside that line (`startChar`), counting context in bytes so multi-byte text
still reaches it, with a `note` giving the match's characters and the part of
the line shown. A match longer than the window starts the window at the
match, and `next` continues it; a reply with no room left says the match
exists but cannot be shown. Files up to 8 MB can be read,
one window at a time. When the sink saves the bytes (the PB-064 store,
`captureSink`), the `web_fetch` reply carries `captured`: the saved copy's
workspace path — read it with `read` for later windows instead of fetching
again — and `cite`, the exact source record and locator prefix a Research
Packet must use for verification to confirm the page. A launch's tools share
a reply allowance, reset before each launch to what its conversation can
still hold; once it is spent a reply carries no text and says so. Refusals
are returned to the model as data with a reason from a closed list, and a
call the role's policy (or the launch allowlist) does not grant is denied
and recorded exactly like any other tool call.

Decision recorded on PB-063: the typed WRITER tools stay orchestration-
owned and are not advertised to the model. Agents keep returning a
structured session reply and orchestration writes through the typed
writers, so every write stays deterministic, schema-pinned, and reviewable;
the model-callable research set is read-only.

## Residual risks

1. **Harness-native tools inside a live model session** (`bash`, `write`, …)
   cannot be intercepted per-call by application code on `0.1.5-rc.2`: the
   SDK surface the adapter embeds has no per-session tool-filter API. Since
   PB-062/PB-063 this is moot for `read`, `web_search`, and `web_fetch`:
   those names are application-owned typed tools, and the Claude loop
   re-checks policy and allowlist per call and never advertises harness-
   native tools. What remains harness-side is enforced at the session gate
   (role must have a policy), by the allowlist carried on every delegation,
   and by the workspace-wide sandbox. Deep per-call enforcement of the
   remaining harness-native tools still needs a harness plugin row (future
   work). The default-deny exposure is bounded: no default policy grants any
   mutating harness-native tool.
2. **Role is caller-supplied metadata.** The runtime enforces role → tools;
   verifying _which orchestration component_ claims a role is orchestration's
   responsibility (budget controller + run records today).
3. **DNS rebinding between check and connect (PB-063; closed by the code
   review fix).** The guard resolves every hostname and refuses any private
   address. Before the fix the connection was opened by `fetch`, which
   resolved the hostname again, so a hostile DNS server could answer the
   check with a public address and the connection with a private one. The
   guard now opens connections itself (`node:http`/`node:https`) through a
   vetted `lookup`: the address the socket connects to passes the same check
   at connect time, every address in the answer must pass, and TLS still
   verifies the certificate against the URL's hostname. It decodes gzip,
   deflate, and br replies as `fetch` did, with the byte limit on the decoded
   bytes. A transport injected for tests (`fetchImpl`) does its own DNS and
   is not pinned.
4. **`write`/`edit`/`bash` remain available** to explicitly constructed
   custom policies (e.g. a future Lead-side plan writer that needs shell
   backing). Any such policy must re-justify them in review; the default
   table grants none.
