# Sanger live run, 2026-11-18

Results only. This branch has no code and shares no history with `main`, so it
is never merged.

- Run `20261118T172250Z-163b23c6`, mode `live` with `--support-reviewer`,
  status `completed`, exit 0.
- Engine: `main` at `fdc2fac` (PR #94). Model `claude-sonnet-5-5`.
- All 15 sources `verified` against `sources.manifest.json`.
- 20 requests (8 synthesis, 12 support reviews), no failures, no retries.
- 61,395 input and 37,200 output tokens; **$0.49** recorded by the run's
  budget, against a $5 ceiling. About 4 minutes.

## Synthesis outcomes, site task (APN 332-100-04)

| Field                               | Outcome                  | Claude's reading          |
| ----------------------------------- | ------------------------ | ------------------------- |
| `land_use.base_zoning_code`         | adopted                  | AE20                      |
| `land_use.base_zoning_name`         | adopted                  | Exclusive Agricultural    |
| `standards.min_lot_area`            | adopted                  | 20 acres                  |
| `standards.front_setback`           | adopted                  | 35 ft                     |
| `standards.side_setback`            | adopted                  | 20 ft                     |
| `standards.rear_setback`            | adopted                  | 20 ft                     |
| `standards.max_height`              | adopted                  | 35 ft                     |
| `standards.max_density`             | deterministic-skipped    | 0.05 du/acre, computed in code |
| `standards.max_lot_coverage`        | refused before launch    | footnote (10) not in the saved source |
| `standards.allowed_uses`            | normalization-rejected   | the pre-adoption check does not recognize this field |
| `land_use.general_plan_designation`, `land_use.overlay_zones` | refused | no saved source |

The adopted readings are in the evidence store
(`workspaces/task-aa7b441e…/evidence/store-1/`). They are **not** in the result
snapshot: the fixed finding rules read value evidence only, so the output's
coverage is the same as the dry run's (site 10 of 22, each parcel 4 of 7).

## Verification, site task

17 subjects: 0 verified at the field level, 9 unsupported, 8 unverifiable. Of
the 12 support reviews, 3 said `supports` and 9 said `insufficient`. Every
`insufficient` gave the same reason: the value offered for review was the
whole quoted passage, not the number in it. No review said `contradicts`.

## What to open

- `sanger-run-01/20261118T172250Z-163b23c6/run-record.json`: the main record,
  including `tasks[].synthesis[].outcomes`.
- `live-attempt.json` and `live-receipt.json`: what was authorized, and what
  was sent and spent.
- `workspaces/task-aa7b441e…/output/research-result-*.json`: the site output.
- `workspaces/task-aa7b441e…/verification/claim-*.json`: each claim's checks
  and the reviewer's reason.
- `workspaces/task-aa7b441e…/research/land-use/assessments-*.json`: one per
  adopted synthesis field.

## Notes

- On Windows the paths are longer than 260 characters. Run
  `git config core.longpaths true` before checking out this branch.
- The run's absolute paths are from the machine it ran on.
- The API key is not in these files. `live-attempt.json` holds the
  authorization's case, ceiling, request cap, model, approver, and date.
- The comparison with the consulting report is not on this branch. The private
  reference and the scorecard stay off GitHub.
- The workspaces hold values from the County parcel layer. Keep this branch
  inside the team.
- The smoke test before the run cost $0.0068 and validated.
