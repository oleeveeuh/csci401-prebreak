# Sanger Lead runs, 2026-12-06 (PB-068)

Results only. This branch has no code and shares no history with `main`, so it
is never merged. The code that produced these runs is on
`fix/lead-reply-packet`: runs 8 and 9 at `8fefa28`, runs 12 and 13 at
`d1c892d` and `f7e5859`, after the merge with `main`'s December 6 changes,
which publish a value only when verification verifies it.

All four runs are `lead:run` on `examples/lead/sanger-site-no-documents/` (the 22
Sanger site fields, APN 332-100-04, no documents supplied), with Claude Sonnet
5.5, live `web_search` and `web_fetch`, and a $5 / 240-request authorization.
Each was scored with PB-075 (`scripts/score-lead-run.mjs`) against the
consulting-report reference.

| Folder | Code | What it is |
| --- | --- | --- |
| [`run-13/`](run-13/README.md) | `f7e5859` | **The final code: the result to report** |
| [`run-12/`](run-12/README.md) | `d1c892d` | Merged code, one fix earlier; the same 8 correct values |
| [`run-8/`](run-8/README.md) | `8fefa28` | Before the merge: the most fields answered, 2 wrong values |
| [`run-9/`](run-9/README.md) | `8fefa28` | Same code and request as run 8, to see how results vary |

## Runs 12 and 13 (the final code)

| | Run 12 | Run 13 |
| --- | --- | --- |
| Fields answered (a value or a status) | 16 of 22 | 15 of 22 |
| Values published, all verified | 9 | 9 |
| Published values agreeing with the reference | **8 of 8** | **8 of 8** |
| Wrong values published | 0 | 0 |
| Launches / requests (support reviews) | 29 / 122 (18) | 30 / 133 (18) |
| Tool calls | 78 | 94 |
| Measured cost | $2.00 | $2.24 |

- Both published APN, state, boundary, zoning code and name, front and side
  setbacks, max height, and flood zone. The boundary is not in the report.
- Held with the reviewer's reason: gross acres and owner (right, but only a
  bare map-service attribute supports them), the rear setback (right, but
  quoted from the side-yard rule), and the planning agency and allowed uses.

## Run 8 against run 9

| | Run 8 | Run 9 |
| --- | --- | --- |
| Fields answered (a value or a status) | **21 of 22** | 19 of 22 |
| Values agreeing with the reference | **12 of 14** | 11 of 14 |
| Supported and correct | 7 | 7 |
| Launches / requests (support reviews) | 28 / 124 (11) | 28 / 119 (12) |
| Tool calls | 91 | 82 |
| Measured cost | $2.18 | $2.02 |

- Both runs agree with the reference on zoning code and name, APN, state,
  flood zone, owner, gross acres, front and side setbacks, max height, and
  lot coverage (`not-applicable`).
- Both differ on the planning agency (named at the division level: scope) and
  allowed uses (the zone's full list against the report's single use).
- `standards.rear_setback` stays remaining in both: the specialist derived it
  from the side-yard rule, and model arithmetic is never a finding.
- The two runs got different fields right on the same code. One paid run is
  not a stable measure of the engine.

## The other runs that day

The other ten full runs (and smaller checks) each found a different failure,
fixed on `fix/lead-reply-packet` before the next run. They are summarized in
`docs/d7/Backlog_Known_Issues_Roadmap.md` section 3a on that branch. All paid
PB-068 runs on December 6 cost about $28.55 together.

## Notes

- On Windows the paths are longer than 260 characters. Run
  `git config core.longpaths true` before checking out this branch.
- `run.log` and the workspace records hold absolute paths from the machine
  they ran on.
- No API key or Langfuse key is in these files. `authorization.json` holds
  each run's ceiling, request cap, approver, and date.
- `research/captured/` holds the public pages the specialists fetched (Fresno
  County GIS services and zoning ordinance, FEMA's flood layer, search result
  pages). `research/packets/` holds the specialists' replies.
- The consulting report's text and values, and the private reference, are not
  on this branch. Keep this branch inside the team.
