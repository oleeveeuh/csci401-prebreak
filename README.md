# Sanger live runs, 2026-11-18

Results only. This branch has no code and shares no history with `main`, so it
is never merged.

| Folder | Run | Engine | What changed |
| --- | --- | --- | --- |
| [`run-1/`](run-1/README.md) | `20261118T172250Z-163b23c6` | `fdc2fac` | First paid run |
| [`run-2/`](run-2/README.md) | `20261118T180325Z-fe2e7ad8` | `a29167c` | After PR #95 (adopted readings reach the output; the reviewer judges the typed value) and Langfuse tracing |

Each folder has the full run directory under `sanger-run-01/` and a README
with every site field: its value, whether it agrees with the consulting
report, its verification result, and the source it cites.

## Run 1 against run 2, site parcel APN 332-100-04

| | Run 1 | Run 2 |
| --- | --- | --- |
| Requests / cost | 20 / $0.49 | 20 / $0.49 |
| Fields in the output | 10 of 22 | **16 of 22** |
| Agree with the report | 6 of 9 compared | **11 of 15** compared |
| Verified claims | 1 | **6** |
| Support reviews that said `supports` | 3 of 12 | 7 of 12 |
| Fields the report answers that the run did not | 11 | 5 |
| Langfuse trace | no | yes |

The five fields added in run 2 (minimum lot size 20 acres; front, side, rear
setbacks 35 / 20 / 20 ft; height 35 ft) all agree with the report and are all
verified. Run 1 read the same values, but they stayed out of the output.

## What is the same in both

- All 15 saved sources passed their SHA-256 check; the same 6 are cited.
- The three other parcels: APN, acreage, county, and state for each.
- Differences from the report that are `scope`, not substance: acreage 78.76
  (computed from the County outline) against the report's rounded figure; the
  planning agency named as the County rather than its department; FEMA's full
  Zone X label.
- Still remaining: owner (not published online), controlling entity and
  sphere of influence (no lookup produces them), General Plan designation and
  overlays (no saved source a lookup reads), and lot coverage (Table 2-3's
  footnote is missing from the saved source).

## Known problem in run 2

`standards.allowed_uses` reached the output as the sentence introducing
Table 2-2 instead of a list of uses. Verification marked it `unsupported` and
scoring counts it as `our-error`. The follow-up fix accepts an adopted list
reading only when it is a real list.

## Notes

- On Windows the paths are longer than 260 characters. Run
  `git config core.longpaths true` before checking out this branch.
- The run records hold absolute paths from the machine they ran on.
- No API key or Langfuse key is in these files. `live-attempt.json` holds each
  run's authorization: case, ceiling, request cap, model, approver, date.
- The consulting report's text and values, the private reference, and the
  scorecard tables are not on this branch.
- The workspaces hold values from the County parcel layer. Keep this branch
  inside the team.
