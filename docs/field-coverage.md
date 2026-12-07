# PB-011: requested-field coverage

A research request names the fields it wants (`requestedFieldIds`). Coverage
keeps one internal record per requested field, saying where that field's
research stands during a run. Unrequested catalog fields get no record, so
nothing schedules them. The full PB-005 catalog is still used to validate the
fields and to copy each field's domain and value kind.

- Schema: `src/schemas/field-coverage.ts`
- Functions: `src/orchestration/field-coverage.ts`
- Saved at `coverage/field-coverage.json` in a [PB-010 stakeholder workspace](stakeholder-workspace.md)

## Source of truth

**`coverage/field-coverage.json` is the source of truth for where each
requested field stands.** The `requestedFieldIds`, `attemptedFieldIds` and
`remainingFieldIds` lists that PB-010 writes to `plan/research-state.json` are
only the snapshot taken when the workspace was initialized. Coverage doesn't
update them. Anything that needs a field's current state, including the
output's field lists, reads it from coverage.

## Record

```json
{
  "fieldId": "parcel.apn",
  "domain": "parcel",
  "valueKind": "text",
  "state": "completed",
  "findingStatus": "evidenced"
}
```

| Property                | Meaning                                                                    |
| ----------------------- | -------------------------------------------------------------------------- |
| `fieldId`               | A requested field ID                                                       |
| `domain`, `valueKind`   | Copied from the catalog when coverage is created                           |
| `state`                 | One of the internal states below                                           |
| `findingStatus`         | The finished finding's status. Present exactly when `state` is `completed` |
| `existingFindingStatus` | The status of an existing finding the request supplied for this field      |

The file holds `{ coverageVersion: 1, taskId, catalog: { id, version }, records }`,
with one record per requested field, in request order.

## Internal states

| State       | Meaning                                            |
| ----------- | -------------------------------------------------- |
| `pending`   | Requested, not yet handed to anyone                |
| `assigned`  | Handed to a research round or agent                |
| `attempted` | Researched, but without a finished finding yet     |
| `completed` | Has a finished finding; `findingStatus` says which |
| `remaining` | The run stopped before the field was completed     |

Allowed moves (`COVERAGE_TRANSITIONS`):

| From        | To                                                                           |
| ----------- | ---------------------------------------------------------------------------- |
| `pending`   | `assigned`, `remaining`                                                      |
| `assigned`  | `attempted`, `pending` (the assignment came back empty), `remaining`         |
| `attempted` | `completed` (with a finding status), `assigned` (another round), `remaining` |
| `completed` | none                                                                         |
| `remaining` | none                                                                         |

`transitionField` refuses any other move, and refuses to complete a field
without a finding status.

### Final within one run only

`completed` and `remaining` are final **within one run**: no move leaves them,
and `saveFieldCoverage` refuses to change a field the saved file already has
in either state.

They are not final forever. When an interrupted run resumes (PB-018), its
fields left `remaining` will need to be researched again. That should be an
explicit step at the start of the new run that reopens them to `pending`, not
a move inside a run. Nothing here blocks adding it: the states,
`COVERAGE_TRANSITIONS` and the file format can stay as they are.

> **Note (PB-018, added by Rishi):** that step now exists as
> `reopenFields(workspacePath, fieldIds)` in `src/orchestration/field-coverage.ts`.
> It reopens only `completed` or `remaining` fields to `pending`, clears their
> finding status, keeps any existing-finding note, and changes no other field.
> `COVERAGE_TRANSITIONS`, `saveFieldCoverage`, and the file format are
> unchanged. Its tests are in `tests/orchestration/field-coverage-reopen.test.ts`;
> see [retry and resume](retry-resume.md).

## Internal states never reach the output

The coverage states are not finding statuses. None of them is in the catalog's
`findingStatuses`, and the `Finding` schema rejects them. The output sees
coverage only as two field lists, from `coverageFieldLists(coverage)`:

- `attemptedFieldIds`: the `completed` fields.
- `remainingFieldIds`: every other field.

Note that the internal `attempted` state is not the same as the output's
`attemptedFieldIds`. In the sponsor's output, every attempted field has a
finding. A field that was researched but has no finished finding is still
remaining, so unfinished research is never presented as finished.

When a run stops, for example because its execution budget (PB-014) runs
out, `markUnfinishedRemaining(coverage)` moves every unfinished field to
`remaining`.

A Workspace Lead run goes one step further: a `completed` field is in the
saved result only when its finding compiled and the final claim
verification verified it. A field whose verdict is anything else
(`unsupported`, `contradicted`, or `unverifiable`, including when the
support review did not run) is moved back to `remaining` with the verdict
as its reason, so the result's `attemptedFieldIds` are only verified
findings. See [workspace-lead.md](workspace-lead.md#the-research-result-pb-070).

## Existing findings

A request may carry `existingFindings`. The sponsor hasn't said yet whether a
resumed run should skip those fields, re-check them, or only use them as
inputs. Until then, every requested field starts `pending`, even when an
existing finding covers it, and the record notes that finding's status in
`existingFindingStatus`. An existing finding never completes a field. This
matches the request intake rule that supplied findings are never promoted to
evidence or marked completed. The code marks this `PROVISIONAL(Q7)`.

## Functions

| Export                                          | Use                                                                     |
| ----------------------------------------------- | ----------------------------------------------------------------------- |
| `createFieldCoverage(request, catalog?)`        | Build pending records for a request; no files                           |
| `transitionField(coverage, id, to, status?)`    | Move one field; returns new coverage                                    |
| `markUnfinishedRemaining(coverage)`             | Move every unfinished field to `remaining`                              |
| `coverageFieldLists(coverage)`                  | `{ attemptedFieldIds, remainingFieldIds }` for the output               |
| `initializeFieldCoverage(workspace, opts?)`     | Write `coverage/field-coverage.json` from the workspace's saved request |
| `readFieldCoverage(workspace, opts?)`           | Read and check the saved coverage                                       |
| `saveFieldCoverage(workspace, coverage, opts?)` | Replace the saved coverage atomically                                   |

`initializeFieldCoverage` first runs PB-010's `inspectStakeholderWorkspace`,
so it refuses a damaged workspace or a catalog that drifted from the
workspace's snapshot. It never overwrites an existing coverage file. Like
PB-010, it returns `{ ok: true, coveragePath, coverage }` or
`{ ok: false, errors }` (codes `invalid-workspace`, `exists`, `write-failed`)
instead of throwing.

The other functions throw `FieldCoverageError`:

- `unknown-field`: the field isn't requested, or isn't in the catalog.
- `invalid-transition`: a move that isn't allowed.
- `invalid-coverage`: the file is missing or malformed, or doesn't match the
  workspace. "Doesn't match" means a different task or catalog, records that
  differ from `requestedFieldIds` one-for-one in order, or a domain or value
  kind that differs from the catalog.

All functions take an optional `catalog` (PB-005's bundled catalog by
default). A caller-supplied catalog must be the full catalog, not an ID-only
lookup, because coverage copies each field's domain and value kind from it.
