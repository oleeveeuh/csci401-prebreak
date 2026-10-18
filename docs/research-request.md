# PB-003: standalone research-request intake

This implements the request boundary in the research-engine contract attached
to Aaron Cassar's September 23, 2026 email about Deliverable 3. Prebreak owns
the application, project storage, external task queue, final dossier assembly,
and publication. The team owns the standalone research engine.

The actual sponsor example initializes a workspace without `targetUnits`,
`projectType`, or an application `projectId`. It requests five fields from the
139-field catalog. The canonical dossier's completeness requirement does not
mean researching all 139 fields on every request.

## API and PB-005 integration

Import `ResearchRequest`, `parseResearchRequest`, `RequestedFieldLookup`, and
`createRequestedFieldLookup` from `src/schemas/index.ts`. The new initializer
and inspector are in `src/orchestration/research-workspace.ts`:

```ts
// PB-005's fully validated, immutable requestedFieldLookup is the default.
const result = initializeResearchWorkspace(suppliedRequestJson, absoluteRoot);
const inspection = inspectResearchWorkspace(result.workspacePath);
```

`ResearchRequest.parse` validates shape only. `parseResearchRequest` also checks
catalog membership; the initializer always uses that stronger validation before
creating a workspace. Errors include field/index paths and useful reasons.

PB-005 now supplies the full catalog schema/loader, field lookup, value-kind and
status/authority vocabularies, and an immutable requested-ID lookup. PB-003 uses
that lookup by default in both `parseResearchRequest` and workspace intake.
Planning/routing is still future engine work. The shared intake interface is:

```ts
interface RequestedFieldLookup {
  readonly catalogId: string;
  readonly catalogVersion: number;
  readonly fieldIds: ReadonlySet<string>;
}
```

The former temporary catalog validator has been removed. The compatible
`createRequestedFieldLookup` export now delegates to PB-005's `FieldCatalog`
schema and returns an immutable lookup. It validates the complete catalog,
including metadata, counts, unique IDs, domain prefixes, value kinds, and the
declared vocabularies. An ID-only document cannot become an authoritative lookup.

The bundled catalog is loaded by PB-005 relative to its module, independent of
the current directory. A caller using a different complete catalog can pass a
lookup explicitly to parsing, initialization, and inspection. Use
`createRequestedFieldLookup(loadFieldCatalog(path))` to retain full validation.
PB-004's current output validator uses the bundled catalog; changing the engine's
catalog requires coordinating that result boundary too.

PB-004's finding/result schemas are integrated through the same public schema
exports. An integration test parses the sponsor's request and result, checks
their field scope against the same catalog, and preserves the initial workspace
as unattempted. Parsing a fictional result fixture is not a research run.
`existingFindings` entries are validated as PB-004 findings using the team's
current output schema and the sponsor's official status vocabulary, and never promoted to
evidence, never marked completed. Two honest caveats: rejection is
all-or-nothing (one malformed finding fails the whole request, by design —
intake must not guess which records to keep), and some PB-004 value shapes
are explicitly provisional pending sponsor answers, so a real sponsor payload
may require relaxing those shapes once a nonempty prior-findings example
arrives. This intake restriction is a provisional team choice, not a confirmed
nonempty input contract from the sponsor. Older workspaces containing arbitrary
opaque prior findings may no longer pass inspection under this validator.
The workspace retains the supplied finding JSON values, including text whitespace:
PB-004's schemas trim text per their own output conventions, but validation
gates only — the stored request is the sponsor's audit trail, not the
normalized one. Only shape and vocabulary are checked; semantic claims inside
a finding (that a source exists, that candidates agree) are still not
verified at intake.

Two validation APIs share one implementation: `parseResearchRequest` throws a
Zod error whose issues carry field paths, and `validateResearchRequest`
returns `{ ok: false, errors: [{ path, message }] }` for callers that do not
want exceptions. `RequestedFieldLookup` is declared by PB-005's
field-catalog module (the single owner of that contract) and re-exported here
so the documented public import path is unchanged.

## Input behavior and provisional choices

| Field               | Handling                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`           | Required literal `1`; other versions fail.                                                                                                                      |
| `taskId`            | Required opaque nonblank string, maximum 128 characters; stored unchanged, not assumed to be a UUID.                                                            |
| `objective`         | Required nonblank text.                                                                                                                                         |
| `subject`           | APN, address, jurisdiction, county, state, and lat/lon retained. APNs stay strings. Known properties may be absent/null; supplied coordinates must be in range. |
| `projectContext`    | Required object, optional development intent and notes, arbitrary JSON extensions. No target units or separate project type required.                           |
| `requestedFieldIds` | Required nonempty list of known IDs. Duplicate IDs fail with their index; order is preserved.                                                                   |
| `existingFindings`  | Required array, each entry validated against PB-004's `Finding` schema (official status vocabulary); retained as supplied, never promoted or marked complete.   |
| `documents`         | Required array of references with unique IDs, names, and relative input-bundle paths. Empty is valid.                                                           |

Additional JSON properties on requests, subjects, project context, and document
references survive parsing. Invalid non-JSON extensions fail instead of being
silently discarded. No trimming/coercion changes the supplied values.

The sponsor supplied representative examples, not an exhaustive schema. Confirm
these provisional choices before treating them as a finalized sponsor contract:

- A subject needs at least one APN, address, or coordinate pair. A bare APN is
  accepted but needs disambiguation before research can establish parcel identity.
  County is not mandatory at intake; confirm minimum locator requirements.
- All eight top-level properties are required, including empty arrays. Confirm
  whether omitted findings/documents should instead be defaulted.
- The only supplied prior-findings example is `[]`. Schema validation of
  findings is implemented; semantic validation (source existence,
  cross-finding consistency), merging, and resume decisions still await a
  nonempty sponsor example.
- Document paths use `/` relative to the caller's input bundle. Absolute paths,
  drive letters, backslashes, empty/`.`/`..` segments, control characters,
  Windows-reserved device names (CON, PRN, AUX, NUL, COM1–9, LPT1–9, matched
  on the stem before any extension), and trailing dots or spaces fail. Confirm
  whether future delivery includes URLs or other storage locators.

No sponsor question was sent as part of this implementation.

## Workspace handoff

Format `research-engine-1` is keyed by the unchanged `taskId`. A SHA-256 digest
of that ID produces a portable directory segment; caller text is never used as
a filesystem path or silently converted into an application project ID.

| File                                | Content and intended use                                                                                                                                              |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace.json`                    | Format, task ID, creation time; written last as the initialization marker.                                                                                            |
| `inputs/research-request.json`      | Complete validated request, including context, requested IDs, prior findings, and document references.                                                                |
| `inputs/resolved-site-context.json` | Separate task-scoped facts, all initially null; supplied claims never become verified facts automatically.                                                            |
| `inputs/document-references.json`   | References marked `reference-only`, with `caller-input-bundle` path base. No existence check, extraction, copied original, MIME type, or hash is claimed.             |
| `coverage/field-lookup.json`        | Snapshot of the PB-005 catalog identity/version and valid IDs; checked against the loaded catalog during inspection, never trusted as a catalog replacement.          |
| `plan/research-state.json`          | Status `initialized`, requested IDs in order, no attempted IDs, all requested IDs remaining, and a note that prior findings are preserved unvalidated in the request. |

The evidence, research, and output directories start empty. No fabricated
findings are emitted. The PDF referenced by the sponsor example was not supplied;
intake still works. A separate ingestion task must securely resolve/copy files
from an explicit input-bundle root, check symlinks and availability, and extract
content. A safe-looking reference alone does not authorize filesystem access.

Initialization reserves a new directory exclusively and refuses existing
workspaces, including concurrent initialization of the same task. It never resets
progress. Invalid requests fail before creating a workspace. Write failures leave
an incomplete directory for inspection; metadata is written last. The inspector
rejects missing/unreadable files, validates the saved request against PB-005's
loaded lookup, checks snapshot/catalog consistency, and checks metadata/site-context identity. It does not validate research
outcomes or implement resume.

## Compatibility and remaining work

Legacy `ProjectBrief`/`ProjectInput`, `initializeWorkspace`, format 2, and the mock
Workspace Lead remain available for the original brief demo. They cannot consume
this new layout. The legacy inspector rejects it, preventing accidental use by
the old mock lead, which rewrites its placeholder research plan.

The PB-005 integration preserves the `research-engine-1` file layout. Earlier
PB-003 workspaces using the same 139-field catalog remain compatible. A catalog
ID/version/membership mismatch fails inspection explicitly; never edit the saved
snapshot or format marker to conceal drift. Legacy original-brief workspaces
still require a fresh research workspace rather than automatic migration.

PB-004's finding/output schemas and PB-005's catalog loader are present and
compatible with intake. Document ingestion, research execution, progress
updates/resume, producing and exporting results, source verification, and the
stakeholder demo are separate tasks. Some PB-004 value encodings and metadata
remain explicitly provisional pending sponsor clarification.
Saving initial state is not a resumable research engine.

## Sandbox verification and example

Run checks only inside a sandbox; these commands make no model calls:

```sh
corepack pnpm typecheck
corepack pnpm lint
corepack pnpm format
corepack pnpm test --configLoader native --pool threads tests/schemas/research-request.test.ts tests/workspace/research-workspace.test.ts
corepack pnpm build
corepack pnpm workspace:research-example
```

The example reads the committed sponsor files, creates a new directory under
`tmp/`, prints its location, and inspects it. It accepts `--request`, `--catalog`,
and `--root` overrides, never deletes an earlier workspace, and refuses reuse of
the same task under an explicit root. Build first to avoid a child-process
TypeScript loader.

The native Vitest loader and thread pool avoid sandboxed loader-spawn restrictions.
The integrated harness diagnostics now report `EPERM` explicitly. Six process
tests require a sandbox permitting child Node processes; the remaining tests pass
in the current Windows sandbox. Do not bypass the sandbox or suppress failures.
See [the current validation and branch handoff](pb-003-validation.md).
