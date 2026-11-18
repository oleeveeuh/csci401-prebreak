# Sanger dry run, 2026-11-18

Results only. This branch has no code and shares no history with `main`, so it
is never merged.

- Run `20261118T165649Z-d07b76fe`, mode `dry-run` (no model requests, no
  cost), status `completed`, exit 0.
- Engine: `main` at `fdc2fac` (PR #94).
- All 15 sources `verified` against `sources.manifest.json`.

| Task                    | Status    | Fields attempted | Planned model requests |
| ----------------------- | --------- | ---------------- | ---------------------- |
| Site, APN 332-100-04    | completed | 10 of 22         | 10 (8 sent in live mode) |
| Parcel 332-080-39       | completed | 4 of 7           | 0                      |
| Parcel 332-100-22       | completed | 4 of 7           | 0                      |
| Parcel 332-100-23       | completed | 4 of 7           | 0                      |

Every value cites a source and every output passes the contract gate.

## What to open

- `sanger-run-01/20261118T165649Z-d07b76fe/run-record.json`: the main record.
  Status, source checks, each stage's outcome, every field's outcome and
  reason, planned requests, metrics.
- `workspaces/task-aa7b441e…/output/research-result-*.json`: the site parcel's
  output in the sponsor's format, under `output`. The other three
  `workspaces/task-*` folders are the parcel tasks.
- `workspaces/task-*/verification/claim-*.json`: claim verification. With no
  reviewer in a dry run, claims are `unverifiable`.
- `events.jsonl`: the step-by-step log.

## Reproduce

On `fdc2fac` or later, with the five out-of-git source files restored:

```bash
pnpm build && pnpm evaluation:run
```

## Notes

- On Windows the paths are longer than 260 characters. Run
  `git config core.longpaths true` before checking out this branch.

- The run's absolute paths are from the machine it ran on.
- The comparison with the consulting report is not on this branch. The private
  reference and the scorecard stay off GitHub.
- The workspaces hold values from the County parcel layer. Keep this branch
  inside the team.
