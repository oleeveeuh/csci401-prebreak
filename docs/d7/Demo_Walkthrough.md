# Demo walkthrough: a live Lead run on the Sanger site

Demo: https://drive.google.com/file/d/1GgW4jF5mbFI9HyH7_jlsFk5CyboiUVxs/view?usp=drive_link

For whoever records the demo. The demo shows the research engine end
to end with one live run: a research request goes in, the Workspace Lead
runs one research launch per requested field with live web search and
fetch, code types every value and checks it against the page it was read
from, and a research result comes out.

Allow about 10 minutes of setup before recording. The live run takes 5 to
10 minutes and costs about $2 (its authorization caps it at $5).

## 1. Setup (once, before recording)

1. Install Node 22.19 or later and pnpm. From the repository root:

   ```powershell
   pnpm install
   pnpm build
   ```

   `lead:run` runs the compiled `dist/` and refuses to start when `dist/` is
   older than `src/`. Run `pnpm build` again after every pull.

2. Put the Anthropic API key in `.env` at the repository root: copy
   `.env.example` and set `ANTHROPIC_API_KEY`. The dry run needs no key.

3. Write an authorization file under `tmp/` (git-ignored), for example
   `tmp/demo/authorization.json`:

   ```json
   {
     "ceilingUsd": 5,
     "maxRequests": 240,
     "authorizedBy": "<your name>",
     "date": "YYYY-MM-DD"
   }
   ```

   `date` must be the run's date in Pacific time, or the run refuses to
   start. The ceiling ($5 at most) and the request cap (240 at most) cover
   every launch and every support review in the run, and the run stops
   before it would pass either one.

4. Create an empty folder for each run. A workspace is never reused, so a
   second run needs a new folder.

   ```powershell
   New-Item -ItemType Directory -Force tmp\demo\dry, tmp\demo\run-1
   ```

**Keep secrets off screen.** Never open `.env` or print the key, and clear
any terminal history that shows it. The authorization file holds no secret.

## 2. What to show, in order

About 5 to 7 minutes of demo, with the wait during the run cut in editing.

### a. The input (30 seconds)

Open `examples/lead/sanger-site-no-documents/request.json` and point out:

- `subject`: the anchor parcel, APN 332-100-04, in unincorporated Fresno
  County.
- `requestedFieldIds`: 22 fields from the sponsor's catalog (parcel,
  ownership, jurisdiction, land use, development standards, flood zone).
- `documents: []`: nothing is supplied, so the engine finds its own public
  sources.

### b. The plan, at no cost (1 minute)

```powershell
node scripts/run-lead-research.mjs tmp\demo\dry --request examples\lead\sanger-site-no-documents\request.json --authorization tmp\demo\authorization.json --dry-run --elapsed-minutes 90
```

The dry run sends nothing. Point out one launch per field, each with its
role, its tools (`read`, `web_search`, `web_fetch`), and its first turn's
size, and the last lines: the most the run can spend under the
authorization.

### c. The live run (start it, then cut the wait)

```powershell
node scripts/run-lead-research.mjs tmp\demo\run-1 --request examples\lead\sanger-site-no-documents\request.json --authorization tmp\demo\authorization.json --elapsed-minutes 90
```

It prints the workspace path and the authorization, then nothing more until
it finishes. To show progress, list the research packets saved so far from
a second terminal. The workspace folder is named from the request's
`taskId`, so it is the same in every run:

```powershell
$ws = "tmp\demo\run-1\task-a665cb297f301bfc7b712d5c683e81a32c84d5873db633128fe72603d26db257"
Get-ChildItem "$ws\research\packets\*.json" | ForEach-Object { $p = Get-Content $_.FullName -Raw | ConvertFrom-Json; '{0,-36} {1,-18} {2}' -f $p.catalogRowId, $p.resolutionStatus, $p.value }
```

Points to make while it runs:

- Each field gets its own launch of Claude Sonnet 5.5, with at most 7 turns
  and 12 tool calls. The specialist searches the web and fetches pages and
  PDFs. Every fetched page is saved with its SHA-256 hash. The reply is a
  research packet: the value, the passage it was read from, and where that
  passage is on the page.
- The Lead types every value in code (a number, text, or a list), and code
  does all arithmetic. Density, minimum lot area, and acreage are computed
  from cited inputs, never taken from the model.
- A field the specialist cannot answer gets an explicit finding status
  (`not-found`, `requires-document`, or `not-applicable`) with its notes,
  never a guess.
- A field that fails is retried once with a fresh launch. The retry gets
  the fields already found (the parcel, the zone) as leads to check.

### d. The result (2 minutes)

The last lines give the outcome (launches, requests, tokens, cost), the
receipt, and the research result's path. Show:

1. The summary, which names what was published and why each other field was
   held, then the findings:

   ```powershell
   $r = Get-Content (Get-ChildItem "$ws\output\research-result-*.json")[0].FullName -Raw | ConvertFrom-Json
   $r.output.summary
   $r.output.dossierPatches[0].facts | Select-Object fieldId, status, @{n = 'value'; e = { $_.value.value } } | Format-Table -AutoSize
   ```

2. One verified value and how it was verified. In recent runs
   `standards.side_setback` is 20 (feet), from the Fresno County AE district
   ordinance PDF, page 11. The receipt names the final verification record:

   ```powershell
   $rc = Get-Content "$ws\research\lead-receipt.json" -Raw | ConvertFrom-Json
   $v = Get-Content (Join-Path $ws $rc.verificationPath) -Raw | ConvertFrom-Json
   ($v.subjects | Where-Object subjectId -eq 'standards.side_setback').candidates.checks | Format-List passed, note
   ```

   The checks say the source is the captured document, the passage is a
   verbatim quote of page 11, the value is in the passage, and the support
   reviewer agreed that the passage answers the field.

3. One held value. For example, `standards.rear_setback` is held when its
   quote is the side-yard rule: the ordinance's rear-yard line says only
   that the side-yard provisions apply. The engine publishes only what it
   can verify, so a right answer without a verifiable quote stays
   unpublished, with the reason.
4. One status finding, for example `parcel.county` `not-found`, with its
   notes.

### e. The score (optional, 30 seconds)

```powershell
node scripts/score-lead-run.mjs $ws <reference.json> examples/evaluation/sanger-run-01/classifications.json
```

The reference comes from the consultant's report and is not in the
repository. The scorecard's tables print the report's values beside the
run's, so show only the summary lines (Coverage, Accuracy, Citations,
Support, Claims).

## 3. What to expect

Results vary from run to run on the same code: the same fields are not
always answered. Recent runs on this code:

|                                           | Run 12        | Run 13         |
| ----------------------------------------- | ------------- | -------------- |
| Fields answered (a value or a status)     | 16 of 22      | 15 of 22       |
| Values published, all verified            | 9             | 9              |
| Published values agreeing with the report | 8 of 8        | 8 of 8         |
| Launches / requests (support reviews)     | 29 / 122 (18) | 30 / 133 (18)  |
| Time and measured cost                    | 5 min, $2.00  | 5.5 min, $2.24 |

Both runs published the APN (33210004), state (CA), boundary, zoning code
and name (AE20, Exclusive Agricultural), front setback (35), side setback
(20), max height (35), and flood zone (X). The boundary is not in the
report, so it is not compared.

- Since only verified values are published, no published value has been
  wrong.
- Max density and minimum lot area usually end `requires-document`: the
  specialist did not reach the table that states them (a search found
  nothing, or a long ordinance PDF exceeded extraction's page limit).
- Usually held or missed, and why: gross acres and owner are right but held,
  because the support reviewer does not accept a bare map-service attribute
  (`"LOT_AREA":80.0`) as support; the rear setback, as above; the county,
  because the parcel layer has no county attribute; the planning agency and
  allowed uses, because the answers found are not supported (and differ from
  the report's).

## 4. If something goes wrong

| What you see                                             | What to do                                                                               |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `workspace root ... does not exist`                      | Create the folder (setup step 4).                                                        |
| The workspace already exists                             | Use a new, empty folder.                                                                 |
| `dist/` is older than `src/`                             | `pnpm build`                                                                             |
| `the authorization is dated ... but the run date is ...` | Set `date` to today's date in Pacific time.                                              |
| The key is missing, or a 401 reply                       | Check `ANTHROPIC_API_KEY` in `.env` without showing it on screen.                        |
| The run ends `budget-exhausted`                          | The partial result is saved, with the unfinished fields as remaining; show it as is.     |
| The run is too slow for the recording                    | Ctrl+C stops it between steps (a second Ctrl+C exits at once). Show a saved run instead. |

Saved runs, with their workspaces, logs and scorecard summaries, are on the
branch `results/sanger-lead-runs-2026-12-06`: show one of those if a live
run cannot be made.
