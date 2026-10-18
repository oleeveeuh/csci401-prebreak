# PB-010: stakeholder research workspace

PB-008 validates a stakeholder's research request and PB-009 turns its
document references into an internal [document manifest](document-manifest.md).
PB-010 initializes a **durable task-scoped workspace** from those two inputs:
the initial state later research phases read, extend, and are audited against.

Initialization and integrity inspection only. Nothing here implements resume,
executes research, gathers sources, or delegates to agents — a saved workspace
is not a resumable research engine.

## API

```ts
import { initializeStakeholderWorkspace } from '../src/orchestration/stakeholder-workspace.js';

const result = initializeStakeholderWorkspace(request, manifest, absoluteWorkspaceRoot, {
  now: () => new Date(0), // optional, deterministic tests
  // catalog: optional RequestedFieldLookup, PB-005's bundled lookup by default
});
```

Both inputs are re-validated on entry — the request through PB-008's stronger
`validateResearchRequest` (shape **and** catalog membership), the manifest
through the `DocumentManifest` schema — and the two must describe the same
`taskId`. The manifest must also **correspond exactly to the request's document
references** — same IDs, display names, original paths, and canonical
(`normalizedPath`) paths, in the same order. A
manifest from an earlier revision of the same task is rejected before anything
is written, because it would otherwise become the workspace's permanent
document baseline without matching the request beside it. A caller-supplied
catalog that cannot produce a valid field-lookup snapshot is likewise a
structured failure, never a thrown parser error. Like PB-009, the initializer
returns a structured result and never throws for validation or filesystem
conditions:

```ts
type StakeholderWorkspaceResult =
  | {
      ok: true;
      workspacePath: string;
      taskId: string;
      formatVersion: 'stakeholder-research-1';
      createdAt: string;
      files: string[];
    }
  | {
      ok: false;
      errors: ReadonlyArray<{
        path: (string | number)[];
        message: string;
        code?: 'invalid-input' | 'invalid-path' | 'exists' | 'write-failed';
      }>;
    };
```

Every validation runs **before any filesystem write**: an invalid request, a
mismatched manifest, or an unusable root leaves the root directory empty.

## Layout (format `stakeholder-research-1`)

The task directory is `task-<sha256(taskId)>` under the workspace root — the
same portable segment PB-003 uses, so caller text is never a path.

| Path                                | Content                                                                                                         |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `workspace.json`                    | Format version, task ID, creation time. **Written last**: an incomplete write never receives a ready marker.    |
| `inputs/research-request.json`      | The request **exactly as supplied** (see below).                                                                |
| `inputs/document-manifest.json`     | The PB-009 manifest verbatim, including unavailable entries with their statuses and reasons.                    |
| `inputs/resolved-site-context.json` | Task-scoped site facts, all null; supplied claims never become resolved facts automatically.                    |
| `coverage/field-lookup.json`        | Snapshot of the PB-005 catalog identity, version, and valid field IDs, for reproducibility and drift detection. |
| `plan/research-state.json`          | Status `initialized`, requested/attempted/remaining field IDs, prior-findings handling note.                    |
| `plan/notes.json`                   | `{ taskId, notes: [] }` scaffold.                                                                               |
| `plan/open-questions.json`          | `{ taskId, questions: [] }` scaffold.                                                                           |
| `plan/candidate-sources.json`       | `{ taskId, sources: [] }` scaffold.                                                                             |

Phase directories `evidence/`, `research/`, `verification/` (new in this
format), and `output/` start empty. The `stakeholder-research-1` marker is
deliberately different from `research-engine-1`: this layout persists the
document manifest and verification scaffold, so neither reader may accept the
other layout.

### Immutable request snapshot

PB-004's finding schema trims text while validating, but the workspace is the
sponsor's audit trail. Validation gates; storage preserves: the saved request
is the supplied object byte-for-byte, whitespace included, as in the
research-engine-1 intake.

## Overwrite, resume, and determinism

- The task directory is reserved with a **non-recursive** `mkdir`, which
  refuses existing directories, files, and symlinks — including simultaneous
  initialization of the same task. A collision returns a structured error with
  `code: 'exists'`; nothing is overwritten and no resume path exists yet.
- Write failures leave the incomplete directory for inspection and return
  `code: 'write-failed'` — they are never cleaned up automatically. This
  includes a root that cannot be created at all (a file occupies the path, or
  it is not writable): every filesystem condition is a structured result, and
  none throws.
- Filenames, JSON formatting (2-space, trailing newline), file order, and the
  directory layout are stable, and `now` is injectable, so tests can produce
  byte-identical workspaces.

## Inspection

`inspectStakeholderWorkspace(workspacePath, catalog?)` mirrors the
research-engine-1 inspector: required files present, the saved request
re-validated against the loaded catalog, the catalog snapshot checked for
drift, and task identity consistent across `workspace.json`, the manifest, the
site context, and the research state. It returns
`{ valid, missing, errors, taskId }` and never verifies research outcomes or
resumes anything.

## Path safety

Reuses the existing rules rather than new ones: the root must be absolute with
no `..` segments, task identity becomes a hash segment, and every created file
and directory uses a **literal name** from the layout above. No task ID,
manifest path, or other input value is ever used as a filesystem path — the
manifest's document paths describe the caller's input bundle and are persisted
as data, never resolved for writes.

## What PB-010 deliberately does not do

- **No resume.** Inspection detects a damaged workspace; it does not rebuild
  or continue one. Overwriting is refused, and recovery is human work.
- **No research execution.** Planning, source gathering, verification, and
  output remain separate tasks.
- **No migration, in either direction.** Existing `research-engine-1`
  workspaces keep working unchanged, and the formats never read each other —
  enforced, not just documented: a `stakeholder-research-1` workspace fails
  the research-engine-1 inspector and vice versa.

## Verification

```sh
pnpm typecheck
pnpm lint
pnpm format
pnpm test --configLoader native --pool threads tests/workspace/stakeholder-workspace.test.ts
pnpm build
```

The tests build manifests through the real PB-009 builder against temporary
input bundles and initialize workspaces in temporary roots. They read no real
documents, make no model calls, and never write outside those roots.
