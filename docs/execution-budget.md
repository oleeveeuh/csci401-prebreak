# Execution budget

Every run is bounded by six hard limits (PB-014). The limits are defined in
`src/schemas/run-record.ts` (`BudgetLimits`) and enforced during a run by
`BudgetController` in `src/orchestration/budget-controller.ts`.

## Limits and defaults

| Limit                 | Bounds                                     | Default   | Valid values          |
| --------------------- | ------------------------------------------ | --------- | --------------------- |
| `maxResearchRounds`   | Research rounds started                    | 3         | whole number, 1 to 64 |
| `maxDelegationDepth`  | Subagent levels beneath the Workspace Lead | 1         | exactly 1             |
| `maxTokens`           | Input plus output model tokens             | 2,000,000 | whole number, above 0 |
| `maxToolCalls`        | Tool calls                                 | 2,000     | whole number, above 0 |
| `maxElapsedMs`        | Elapsed time, in milliseconds              | 1,800,000 | whole number, above 0 |
| `maxEstimatedCostUsd` | Estimated cost, in US dollars              | 25        | 0 or more             |

The defaults are the team's choice and not yet confirmed by Prebreak.

## Choosing limits for a run

| Export                           | Use                                                                       |
| -------------------------------- | ------------------------------------------------------------------------- |
| `defaultBudgetLimits()`          | The defaults above                                                        |
| `resolveBudgetLimits(overrides)` | The defaults with a run's overrides applied, e.g. `{ maxToolCalls: 500 }` |
| `parseBudgetLimits(input)`       | Validate a complete set of limits                                         |

Overrides name only the limits being changed. An override given as
`undefined` keeps the default. Invalid values, unknown limit names, and any
delegation depth other than 1 throw `BudgetError` with kind
`validation-failed`; the message names each failing limit. Pass the result to
`new BudgetController(limits)` or to `runWorkspaceLeadSkeleton` as
`options.limits`.

## During a run

| Method                         | Use                                                                 |
| ------------------------------ | ------------------------------------------------------------------- |
| `startRound()`                 | Start the next research round; returns its number                   |
| `record(delta)`                | Add tokens, tool calls, elapsed time, and cost; returns totals      |
| `assertDelegationDepth(depth)` | Refuse delegation deeper than one level                             |
| `snapshot()`                   | Usage so far (tokens, tool calls, time, cost)                       |
| `researchRounds`               | Rounds started so far                                               |
| `remaining()`                  | Budget left under each limit except delegation depth, never below 0 |
| `exhaustion`                   | The limitation record of the first limit reached, or `undefined`    |
| `resumeState()`                | Rounds, usage, and any exhaustion record, to save between calls     |

### Continuing a run across calls

A run split across calls, like the Workspace Lead's, keeps one budget by
saving `resumeState()` and passing it back:

```ts
const saved = controller.resumeState(); // JSON-safe
// ...a later call...
const controller = new BudgetController(limits, { resumeFrom: saved });
```

The restored controller has the same rounds, totals, and `remaining()`. An
exhausted run stays exhausted: its `exhaustion` record comes back and
`startRound()` still refuses. Saved state is validated. Malformed totals, a
malformed exhaustion record, or totals already over a limit with no
exhaustion record all throw `BudgetError` with kind `validation-failed`.

## When a limit is reached

`startRound()` and `record()` throw `BudgetError` with kind `budget-exceeded`.
The error carries a `limitation` record (`BudgetLimitation`):

```json
{
  "kind": "budget-limit-reached",
  "limit": "maxToolCalls",
  "limitValue": 2000,
  "observed": 2004,
  "totals": {
    "researchRounds": 2,
    "inputTokens": 812000,
    "outputTokens": 95000,
    "toolCalls": 2004,
    "elapsedMs": 1410000,
    "estimatedCostUsd": 11.42
  },
  "message": "budget limit \"maxToolCalls\" exceeded: ...",
  "occurredAt": "2026-10-12T12:00:00.000Z"
}
```

`observed` is the usage that crossed the limit. For rounds, it is the number
of the round that was refused, and that round is not counted as started.

Once a limit is reached, the run stays stopped: `startRound()` refuses every
new round, whichever limit was reached. What `record()` does next depends on
the limit:

- After a token, tool-call, time, or cost limit, every later `record()`
  throws, because those totals only grow and stay over the limit.
- After the round limit, `record()` still accepts usage, so work already
  running when the run stopped is counted. It throws once that usage crosses
  one of the other four limits.

`exhaustion` keeps the first limit reached, which is the reason the run
stopped.

A delegation-depth violation is a rule broken by the caller, not budget
used up, so it throws with kind `delegation-depth` and creates no
limitation record.

## How a stopped run is reported

`runWorkspaceLeadSkeleton` saves a run stopped by its budget in
`audit/audit-draft.json` with:

- `status: "budget-exhausted"`
- a failure of kind `budget-exceeded`
- the limitation record in `limitations` (empty for runs that stayed within
  budget; older records without the list still parse)

Unfinished research is never presented as finished. The Lead writes no packet
and no task outcome for the work it stopped. In the output returned to
Prebreak, fields not finished stay in `remainingFieldIds`, and
`validateOutput` rejects a finding for any field that is not in
`attemptedFieldIds` (see [the field catalog and findings](findings-and-catalog.md)).

## Known limitations

- **The cost limit can't trigger yet.** The controller only counts cost that
  callers report through `record({ estimatedCostUsd })`. The harness does not
  report a cost today, so the Lead records none. Whoever wires in the real
  harness needs to estimate cost from token usage and pass it in.
- **Elapsed time is reported, not measured.** The controller adds the
  `elapsedMs` callers report; it does not read a clock itself.
