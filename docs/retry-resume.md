# PB-018: retry and resume

Resume an interrupted research task, and retry failed work, without repeating
completed research.

## Resuming an interrupted run

Nothing special is needed: call `runLeadStep` again. Each call rebuilds its
state from the workspace records, so a run interrupted at any point continues
from what was saved.

PB-048 adds observability around this loop without changing it: structured
events land in `diagnostics/events.jsonl`, validated checkpoint records are
published under `checkpoints/` at each boundary (including the write-ahead
delegation state), and every failure carries a stable normalized code with a
suggested next action — see [diagnostics](diagnostics.md).

| Where a call stopped                          | What the next call does                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Holding the lock (`plan/lead.lock`)           | Reclaims the lock if it was written on this machine by a process that no longer exists, and records that. Otherwise reports `locked`. |
| During a delegation                           | Puts the field back to be tried again; the interrupted attempt counts.                                                                |
| After saving coverage, before saving the plan | Treats coverage as the newer record: a field it shows completed or remaining is final, and the plan is corrected to match.            |
| Between calls                                 | Nothing to recover; the next call continues the plan.                                                                                 |

Every recovery is recorded in the plan history. Completed fields are never
delegated again, and their packets are never rewritten.

## Seeing where a task stands

`inspectLeadProgress(workspace)` reports each requested field as:

- **completed**: finished with a finding (`evidenced`, `derived`, `conflicting`, `not-applicable`, or `requires-document`);
- **incomplete**: still being worked on;
- **failed**: left `remaining` when the run stopped, dropped after its last attempt, or completed as `not-found` or `unavailable`.

For each field it gives the reason, attempts and attempt limit, accepted
packet files, delegation rejections, and retries. It also lists any recovery an
interrupted call left pending (`pendingRecovery`). It writes no Lead state.

## Retrying one failed field

```ts
retryField(workspace, fieldId, { reason: 'the county records are online now' });
```

Only failed fields can be retried. The field's coverage goes back to `pending`
(for a completed or remaining field, through PB-011's `reopenFields`), its step
goes back to `planned`, and it gets one more attempt. **No other field changes:**
their coverage records, steps, packets, and open questions stay byte-identical,
and the retried field's earlier packets are kept, since a new attempt writes a
new file. The next `runLeadStep` call delegates only that field.

Each retry is recorded in the plan's `retries`: the field, reason, previous
state and finding status, attempts so far, new attempt limit, and any budget
raise.

### Budget

A retry runs on what is left of the run's budget. If the budget is used up
(an exhaustion is recorded, no research rounds remain, or a token, tool-call,
or time budget is at zero), the retry is refused with `budget-exhausted`.

To retry anyway, raise the limits explicitly:

```ts
retryField(workspace, fieldId, { reason: '…', raiseLimits: { maxResearchRounds: 3 } });
```

The raised limits must be valid and must leave room for the retry, or the call
fails with `invalid-limits`. Usage so far still counts against them. The raise
is recorded with the retry, including the exhaustion it cleared.

### Retries an audit asks for (PB-041)

A PB-041 review can find that a completed field's evidence is unsupported.
Its correction loop then calls:

```ts
retryField(workspace, fieldId, {
  reason: '…',
  auditCorrection: { auditId, reviewId, correctionIds },
});
```

With `auditCorrection`, a field that completed with a finding can be
reopened too, not only a failed one. A field still being worked on never
is. The retry records `requestedBy: { kind: 'audit-correction', … }`. Budget
rules are the same as for any retry. See
[the correction loop](entitlement-audit.md#phase-2-the-correction-loop).

## Limits

- The usage of a call interrupted mid-delegation is not counted: the plan
  saved before the delegation does not include it.
- If `retryField` itself is interrupted between its coverage and plan saves,
  the field stays failed and the retry can simply be repeated.
- Lock reclaiming only works on the same machine; a lock from another
  machine has to be removed by hand once that call is known to be gone.

## Code and tests

`src/orchestration/lead-progress.ts`, `lead-retry.ts`, `lead-lock.ts`, and
`reconcileWithCoverage` in `lead-step.ts`; `reopenFields` in
`field-coverage.ts`. Tests: `tests/orchestration/lead-resume.test.ts` and
`field-coverage-reopen.test.ts`.
