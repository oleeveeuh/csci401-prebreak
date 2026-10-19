# PB-017: delegation depth

Only the Workspace Lead may launch agents: specialists today, and Case Scouts
when they arrive. They run exactly one level below the Lead, and none of them
may launch agents of its own.

## Where it is enforced

Every launch goes through `launchSpecialist(runtime, launcherRole, request)` in
`src/orchestration/delegation-guard.ts`. The Workspace Lead (PB-016) launches
nothing any other way.

| Rule                                      | Checked           | Rejection kind    |
| ----------------------------------------- | ----------------- | ----------------- |
| Only `workspace-lead` may launch an agent | before the launch | `non-lead-role`   |
| Exactly one level below the Lead          | before the launch | `depth`           |
| The Lead may not launch another Lead      | before the launch | `lead-as-child`   |
| A child is offered no `subagent` tools    | before the launch | `delegation-tool` |
| A child launched no agents of its own     | after the launch  | `child-agent`     |

These sit on top of the rules that already existed: `MAX_DELEGATION_DEPTH = 1`,
budget limits that refuse any other depth, the role tool policy that lets only
the Lead hold delegation tools, and the adapter and mock runtimes refusing
depth other than 1.

The `child-agent` check is the one that matters at run time. The harness
reports agents a session launched as child sessions (`childSessionIds`). If a
specialist launched any, what it returned may rest on work a deeper agent did,
so the Lead adopts nothing from it. The child did run, so its usage still
counts against the budget.

## How rejections are recorded

A rejected delegation is recorded in `plan/lead-plan.json` under
`delegationRejections` (schema `DelegationRejection` in
`src/schemas/workspace-lead.ts`): the kind, launcher role, target role, depth,
field, session IDs involved, a message, and the time. It is also written to the
plan history, and the call returns the outcome `delegation-rejected`. The
field goes back to `pending` and is retried like any rejected reply, within
its attempt limit. Plans saved before PB-017 load with an empty list.

## Limits

The checks above run in this repository's code. They refuse and record a
child that delegated, but on their own they cannot stop the model inside a
harness session from calling a harness tool, because the pinned SDK has no
per-session tool allowlist.

The harness side is covered separately: the DeepSeek adapter launches the
runtime with a profile patch that disables every agent-starting tool row
(`subagent`, `subagent_fork`, `workflow`, `ralph`, and the child-control
tools; `src/harness/no-delegation-patch.ts`). `verify:harness` checks the
composed configuration (`delegation-tools-disabled`) without credentials.
That a live session really lacks those tools rests on the pinned loader's
documented `disabled` behavior and has not been checked with a model run; if
it did not hold, the `child-agent` check above still refuses and records the
result.

## Tests

- `tests/orchestration/delegation-guard.test.ts`: role-based tests. Every known
  role and a future `case-scout` tries to launch, and only the Lead succeeds.
  Also covers depth 0, 2, and 3, a Lead launching a Lead, each delegation
  tool, the default role policies, and a child that launched agents.
- `tests/orchestration/lead-step.test.ts` ("delegation depth"): the Lead
  rejects and records a child that launched agents, adopts nothing, counts its
  usage, keeps rejections across calls, and still loads older plans.
