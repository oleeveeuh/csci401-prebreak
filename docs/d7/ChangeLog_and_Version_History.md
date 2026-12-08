# Changelog and Version History

Prebreak, CSCI 401 Fall 2026, Team 2 (Olivia Liau, Ian Gravallese, Jin Yang,
Kamal Nallandighal, Rishi Sujit).

Versions follow the course deliverables. The final handoff is tagged
`v1.0.1-d7`; `v1.0.0-d7` marks the first D7 release (December 5). Earlier versions are not tagged in git; each is described by its
date range and pull requests (#N links to the GitHub pull request), and the
deliverable write-ups in `docs/` describe them in full.

| Version | Deliverable               | Dates                   | Write-up                            |
| ------- | ------------------------- | ----------------------- | ----------------------------------- |
| 1.0.1   | D7: paid runs and handoff | 2026-12-06 – 2026-12-07 | `docs/d7/` (Backlog §3a)            |
| 1.0.0   | D7: handoff               | 2026-11-17 – 2026-12-05 | `docs/d7/`                          |
| 0.6.0   | D6: Sanger evaluation run | 2026-11-02 – 2026-11-16 | `docs/deliverable-6.md`             |
| 0.5.0   | D5: research layer        | 2026-10-20 – 2026-11-02 | `docs/deliverable-5.md`             |
| 0.4.0   | D4: workspace and Lead    | 2026-10-06 – 2026-10-19 | `docs/deliverable-4.md`             |
| 0.3.0   | D3: foundation and intake | 2026-09-27 – 2026-10-05 | `docs/deliverable-3-integration.md` |

---

## 1.0.1: the first paid Lead runs and the D7 handoff (2026-12-06 – 2026-12-07)

Tagged `v1.0.1-d7`. The paid-run fixes (PB-068) merged in #139, together
with `main`'s December 6 live-readiness fixes (#133–#136, which among other
things publish a value only when verification verifies it). Fourteen paid full runs on the Sanger site
request (22 fields, no documents supplied) found what blocked a real run,
one cause at a time. On the final code, runs 12 and 13 each published 9
verified values, and the 8 the reference has all agree, with no wrong value,
for about $2. Before the merge, run 8 answered 21 of 22 fields with 12 of 14
values agreeing and 2 wrong. Results are in
`docs/d7/Backlog_Known_Issues_Roadmap.md` section 3a.

### Added

- **Statuses as findings.** A specialist's `not-found`, `unavailable`,
  `not-applicable`, or `requires-document` status is saved as a finding with
  its sources and notes, instead of leaving the field remaining.
- **Earlier findings as leads.** Later specialists get the fields already
  found (the zone, the parcel) as leads to check, not as sources.

### Changed

- **Request cap 240.** The run cap and the adapter's maximum rose from 160
  to 240 requests: run 5 stopped at 160 with fields unresearched at half its
  dollar ceiling. The $5 ceiling is unchanged.
- **Launch limits.** 7 turns, 12 tool calls, and 210,000 tokens a launch
  (were 5, 8, and 100,000), and 49,152 input bytes a turn (was 32,768), so a
  specialist can read a map-service reply or an ordinance and still reply.
- **Task text.** Specialists are told which parcel to research, to research
  with their tools before replying, how to write a value code can type
  (setbacks copied with their unit, a map-service value alone), and that the
  property input is a lead, not a source.
- **Retries.** With no documents, a retry goes to a role with web tools.

### Fixed

- Specialist replies are parsed leniently, and the Lead fills the packet's
  identity, task, and usage.
- `supportingPassages` are built from the facts in code, so a copied
  locator can no longer break provenance.
- "thirty-five (35) feet" types as 35 feet.
- A refused API key (401 or 403) stops the run after one launch, with the
  attempt undone, instead of failing every launch.
- A packet may cite a page captured in the same run by its source id alone.
- The Lead's `web_fetch` cap is 16 MiB, so a 2 MB county ordinance chapter
  is no longer refused.
- After the merge with `main`'s per-field value rules and verified-only
  publishing (#134–#136): a status finding skips the verification gate,
  since it claims no value; a source written `{"sourceId": "…"}` is expanded
  like a bare source id; and every field is told when not to use `derived`.
- A PDF locator written `page:11 line:11` is cited as `page:11`, the form a
  PDF locator takes, so setbacks quoted from the ordinance PDF can verify.
- A PDF passage may run across lines of its page, so a table row that
  breaks after "zone" can be quoted with "zone designation" whole.

### Live-readiness fixes (#133–#136, before the paid runs)

- **#133** Lead-run scoring: hand-supplied copies labelled correctly, the
  latest follow-up pass scored, contradicted claims outweigh verified ones.
- **#134** Agents are told the subject parcel and given a packet template;
  the Lead stamps bookkeeping fields; request PDFs are readable by page.
- **#135** Only verified values are published; density, minimum lot area,
  and acreage are computed in code and verified by re-derivation.
- **#136** HTML is read as text; DuckDuckGo links are decoded; 429, 529,
  and 5xx are retried; 90-minute default run; a stale `dist/` is refused.

### Handoff documents

- System overview, setup and deployment guide, quick start (#137, #138).
- Operations runbook and API and data reference (#142, from #141).
- Handoff checklist and verification log (#140, #143).
- Demo walkthrough and PB-068 results (#139).
- README rewritten as an overview with a PB-to-doc map (#144); documents
  brought in line with the paid runs, stale PDFs re-exported, owner credits
  checked (#145, and this release's final docs PR).

The Workspace Lead now runs the research itself on Claude with real tools,
the whole system went through a code review, and every finding was fixed.

### Added

- **Live-path safety (PB-053, #94).** A guard against re-running a finished
  run, clean Ctrl+C handling, and dated live-run authorizations.
- **Langfuse tracing (#91, #97).** Each evaluation run is traced in Langfuse.
  Capturing prompt and response content is opt-in
  (`LANGFUSE_CAPTURE_CONTENT`).
- **controlling_entity (PB-060, #98).** Answered from the permitting
  jurisdiction.
- **Claude tool-use loop (PB-062, #100).** A bounded loop for Claude agents
  that use tools.
- **Research tools (PB-063, #101).** Fetch, search and read tools, all behind
  the role permission gate.
- **Source capture (PB-064, #102).** Pages and files fetched during a run are
  saved as first-class documents with a record of where they came from.
- **Agents on the Claude runtime (PB-065, #110).** Each research agent runs on
  the Claude runtime, and what it returns is stored.
- **The Lead drives the run (PB-066, #103).** The Workspace Lead plans the
  run, launches agents field by field, and retries or drops fields.
- **Verifying lookup values (PB-058, #104).** Values read from saved lookup
  records are verified.
- **standards.allowed_uses (PB-059, #105).** Answered as a list read from
  Table 2-2.
- **Typed Lead results (PB-070, #106).** A Lead run saves a typed result with
  number and list fields.
- **Reading a fetched PDF (PB-071, #107).** The PDF can be read page by page
  in the same launch that fetched it.
- **Measured run ceiling (PB-072, #108).** The ceiling counts measured cost.
  The decided limit is $5 and 160 requests per run.
- **Verification inputs (PB-073, #109).** Lead-run verification gets typed
  values, the re-deriver and an optional record reader.
- **Lead run from a request file (PB-074, #113).** A Lead run can start from
  a request file and is traced.
- **Scoring a Lead run (PB-075, #112).** A Lead research run is scored
  against the reference.
- **Refused fetches (PB-076, #111).** Refused fetches are recorded, and a
  run accepts a copy of the document supplied by hand
  (`pnpm lead:supply`).

### Fixed (code review, #114–#130)

**Security**

- **#118.** The fetch guard checks the address at connection time, so DNS
  rebinding cannot reach a private address.
- **#127.** A fetched PDF is judged by its contents. A fake "PDF" (often an
  error page) is refused.

**Money and budget**

- **#116.** One live authorization pays for exactly one run, whatever
  `--out`, `--run-date` or formatting is used.
- **#117.** Neither the run budget nor a launch's cost limit can be overshot.
  Concurrent launches subtract each other's in-flight reservations.
- **#120.** A Ctrl+C or a refusal before sending is not counted as a request.
- **#125.** A run stopped by its budget saves the result for the fields that
  finished.
- **#126.** A failed turn's diagnostics carry that turn's own usage, recorded
  as unknown when not reported.
- **#129.** The final review's spend is saved to the Lead plan, so a resumed
  run cannot spend it again.

**Correctness**

- **#114.** A list verifies only when every item is carried by a verified
  fact.
- **#115.** Verification matches whole tokens, retried fields compile and
  verify, and a resumed run reopens the fields it stopped on.
- **#124.** Reclaiming a stale Lead lock is serialized, and a run's release
  removes only its own lock.
- **#128.** A `find` window always shows its match, or says why it cannot.
- **#130.** One rule decides when APNs and jurisdiction names match, so
  different spellings of the same one no longer conflict.

**Parsing and scoring**

- **#119.** Numbers and acreage are read whole ("1,200" is no longer read as
  1), and a conflict record can no longer crash the run.
- **#121.** Scoring:
  - locations match within 100 m;
  - counts and years must match exactly;
  - reference values are checked by kind.
- **#122.** Max units and floor area no longer lose a unit to
  floating-point error.
- **#123.** HTML pages in legacy encodings (for example windows-1252) can be
  read and verified.

### Changed

- **Final-run fixes (#95, #96).** Adopted readings reach the output. The
  reviewer judges the typed value. A list reading is adopted only when it is
  a JSON list.
- **Audit statements (PB-056, #99).** They now fit the schema's length limit
  when quoting from live runs.
- **Jurisdiction matching is stricter (#130).** Sources that share a name but
  declare different levels (city vs. county) are refused.
- **`find` phrases must be exact (#128).** Spacing must match and the phrase
  must be on one line. A miss is now reported instead of silent.

---

## 0.6.0: D6, the Sanger evaluation run (2026-11-16)

### Added

- **Sanger evaluation bundle (PB-046, #63, #77).** A request bundle with
  saved public sources.
- **Saved-source resolvers (PB-047, #64, #69).**
- **Evaluation-case runner (PB-043, #67, #93).** Produces a run record and has
  a guarded live mode. A failed stage is contained to itself.
- **Packet ingestion (PB-039, #62, #70, #81).** Covers every agent kind, plus
  conflict comparison and resolution history.
- **Field coverage completion (PB-040, #66).** Includes the assemblage
  max-units derivation.
- **Standards normalization (PB-033, #73, #74).** Includes deterministic
  max_density from Table 2-3.
- **Entitlement audit (PB-041, #61, #82, #89, #92).** Adds a correction loop,
  a Claude audit judge, and an audit CLI.
- **Verified release (PB-042, #68, #72).**
- **Structured diagnostics (PB-048, #72).** Includes checkpoints and Langfuse
  export.
- **Scoring against a reference (PB-044, #65, #76, #78).** Also measures how
  well a run recovers from failures.
- **Claude passage-support reviewer (PB-049, #79, #80, #87).** Includes the
  release-review adapter.
- **Synthesis limits for live runs (PB-050, #83).** An output cap, a timeout
  and an effort setting.
- **Schema additions (#75).** Optional conflict-resolution and
  calculation-record fields, without changing existing hashes.

### Fixed

- **#85 (PB-051).** Support-reviewer hardening.
- **#88 (PB-052).** Standards adoption wiring, and honest run accounting.
- **#86 (PB-054).** Windows paths are redacted in diagnostics and at the
  release gate.
- **#71 (PB-025).** Assessor acreage is normalized, and agreeing items are
  deduplicated.

---

## 0.5.0: D5, the research layer (2026-11-02)

### Added

- **Lookup stages:**
  - parcel assessor (PB-025, #39);
  - site GIS (PB-026, #43);
  - physical conditions and services (PB-027, #46);
  - zoning and planning (PB-028, #42);
  - municipal code and statutes (PB-029, #48);
  - planning cases and comparables (PB-030, #47).
- **Research agents:**
  - Site and Parcel (PB-031, #44);
  - Development Standards (PB-033, #56);
  - Documents and Title (PB-035, #40);
  - Planning History and Comparables (PB-036, #54);
  - configurable Case Scouts (PB-037, #41).
- **Claim verification (PB-038, #49).** Deterministic verification of
  research claims.
- **Anthropic model route (#45).** Live runs go through Anthropic models.
- **Fixture run (#50).** An end-to-end test run on fixtures.

### Fixed

- **#52, #53.** Re-running a lookup appends cleanly, and only requested
  fields are proposed.

---

## 0.4.0: D4, workspace and Workspace Lead (2026-10-19)

### Added

- **Document manifest (PB-009, #13, #18, #19).** Reads are bounded.
- **Stakeholder workspace (PB-010, #14, #16, #17).**
- **Field coverage (PB-011, #22).**
- **Harness adapter (PB-012, #23; PB-013, #30).** An import boundary,
  runtime contract tests, a time limit and structured output.
- **Execution budget (PB-014, #21, #24, #32).** Includes resuming a budget
  across calls.
- **Role-specific tool permissions (PB-015, #28).**
- **Workspace Lead skeleton (PB-016, #25).**
- **Delegation depth (PB-017, #26, #27).** Only the Lead may delegate, one
  level deep.
- **Retry and resume (PB-018, #31, #34).**
- **Documents and subject location (PB-022 to PB-024, #29).** Conditional
  document dispatch, bounded OCR, and subject-location proposals.

### Fixed

- **#20.** Intake rejects Windows-reserved path names.

---

## 0.3.0: D3, foundation and intake (2026-10-05)

### Added

- **Foundation (#1).** Project setup on DeepSeek Harness 0.1.5-rc.2.
- **Research request intake (PB-003, #12).**
- **Finding statuses and output schema (PB-004, #5, #15).**
- **Sponsor field catalog loader (PB-005, #2).**
- **Shared fixtures (PB-006, #9).** Research-request and result fixtures.
- **Continuous integration (PB-007, #3, #8).**
- **Stakeholder input adapter (PB-008, #10).**

### Fixed

- **#4, #7.** Harness launch failures are reported, and stderr is kept on
  timeout.
- **#6.** zod moved to the runtime dependencies.

---

## Tagging the release

After the handoff PR merges:

```sh
git checkout main && git pull
git tag -a v1.0.1-d7 -m "Deliverable 7: final handoff"
git push origin v1.0.1-d7
gh release create v1.0.1-d7 --title "v1.0.1: Deliverable 7 final handoff" \
  --notes "See docs/d7/ChangeLog_and_Version_History.md"
```
