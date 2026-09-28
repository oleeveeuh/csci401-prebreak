# PB-003: standalone research-request intake

This implements the request boundary in the research-engine contract attached
to Aaron Cassar's September 23, 2026 email about Deliverable 3. Prebreak owns
the application, project storage, external task queue, final dossier assembly,
and publication. The team owns the standalone research engine.

The actual sponsor example initializes a workspace without `targetUnits`,
`projectType`, or an application `projectId`. It requests five fields from the
139-field catalog. The canonical dossier's completeness requirement does not
mean researching all 139 fields on every request.

## API and PB-005 handoff

Import `ResearchRequest`, `parseResearchRequest`, `RequestedFieldLookup`, and
`createRequestedFieldLookup` from `src/schemas/index.ts`. The new initializer
and inspector are in `src/orchestration/research-workspace.ts`:

```ts
const lookup = createRequestedFieldLookup(suppliedCatalogJson);
const result = initializeResearchWorkspace(suppliedRequestJson, absoluteRoot, lookup);
const inspection = inspectResearchWorkspace(result.workspacePath);
```

`ResearchRequest.parse` validates shape only. `parseResearchRequest` also checks
catalog membership; the initializer always uses that stronger validation before
creating a workspace. Errors include field/index paths and useful reasons.

PB-005 owns the complete catalog loader, indexes, value kinds, and routing.
Its integration seam is:

```ts
interface RequestedFieldLookup {
  readonly catalogId: string;
  readonly catalogVersion: number;
  readonly fieldIds: ReadonlySet<string>;
}
```

The temporary `createRequestedFieldLookup` bridge validates version 1, a
nonempty catalog ID, unique nonempty field IDs, and the declared count. It uses
the supplied catalog, with no invented IDs or development fallback. It does
not validate domains, labels, value kinds, statuses, authority levels, or the
canonical-dossier policy. PB-005 should return this interface from its fully
validated catalog and replace the bridge at the call site. Teammate agreement
and integration are pending; PB-003 does not complete PB-005.

## Input behavior and provisional choices

| Field               | Handling                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`           | Required literal `1`; other versions fail.                                                                                                                      |
| `taskId`            | Required opaque nonblank string, maximum 128 characters; stored unchanged, not assumed to be a UUID.                                                            |
| `objective`         | Required nonblank text.                                                                                                                                         |
| `subject`           | APN, address, jurisdiction, county, state, and lat/lon retained. APNs stay strings. Known properties may be absent/null; supplied coordinates must be in range. |
| `projectContext`    | Required object, optional development intent and notes, arbitrary JSON extensions. No target units or separate project type required.                           |
| `requestedFieldIds` | Required nonempty list of known IDs. Duplicate IDs fail with their index; order is preserved.                                                                   |
| `existingFindings`  | Required array of opaque JSON, retained without asserting semantic validity or completing any field.                                                            |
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
- The only supplied prior-findings example is `[]`. Request a nonempty example
  before implementing semantic validation, merging, or resume decisions.
- Document paths use `/` relative to the caller's input bundle. Absolute paths,
  drive letters, backslashes, empty/`.`/`..` segments, and control characters
  fail. Confirm whether future delivery includes URLs or other storage locators.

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
| `coverage/field-lookup.json`        | Snapshot of catalog identity/version and all valid IDs; not a full catalog or research plan.                                                                          |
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
rejects missing/unreadable files, validates the saved request against the saved
lookup, and checks metadata/site-context identity. It does not validate research
outcomes or implement resume.

## Compatibility and remaining work

Legacy `ProjectBrief`/`ProjectInput`, `initializeWorkspace`, format 2, and the mock
Workspace Lead remain available for the original brief demo. They cannot consume
this new layout. The legacy inspector rejects it, preventing accidental use by
the old mock lead, which rewrites its placeholder research plan.

There is no automatic migration. Keep previous prototype workspaces intact and
initialize a fresh workspace from a research request. Never invent unit counts
or edit a version marker to make old state appear compatible.

PB-004 owns finding/status/authority vocabulary, and PB-005 owns full catalog
loading. Document ingestion, research execution, progress updates/resume, typed
result export, evidence validation, and the stakeholder demo are separate tasks.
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
Two existing harness process-launch tests previously failed with `EPERM`. Do not
bypass the sandbox or suppress those tests to claim a passing full suite. Record
fresh outcomes in the implementation handoff and status report.
