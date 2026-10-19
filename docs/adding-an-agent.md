# Adding a specialist agent

A specialist agent is a **role**: a system prompt, a tool allowlist, a
delegation depth of exactly 1, and a schema-valid `ResearchPacket` as its
output contract.

## 1. Register the role and its allowlist

Edit `src/harness/tool-permissions.ts`:

- add the role to `KnownRoles`,
- add a `RoleToolPolicy` entry to `defaultRoleToolPolicies()`.

Two rules are enforced by validation:

- only `workspace-lead` may hold a delegation tool (`subagent`, `subagent_fork`,
  `workflow`, or `ralph`; see `DELEGATION_TOOLS`), and every launch goes through
  `launchSpecialist` ([delegation depth](delegation-depth.md)),
- every role needs at least one tool.

```ts
{
  role: 'floodplain-scout',
  tools: ['read', 'web_search', 'web_fetch'],
},
```

## 2. Define the system prompt

Create `src/agents/floodplain-scout.ts` exporting the role's prompt. The
prompt must state:

- the role's research question pattern,
- that the agent **proposes** facts (it never owns the evidence ledger),
- the exact output contract (below).

## 3. The output contract

Every specialist returns one `ResearchPacket`
(`src/schemas/research-packet.ts`). Invariants the schema layer enforces:

| `resolutionStatus`  | Requires                             | Must not carry |
| ------------------- | ------------------------------------ | -------------- |
| `evidenced`         | value + ≥1 proposed fact + ≥1 source | —              |
| `derived`           | value                                | —              |
| `conflicting`       | ≥1 conflict record                   | —              |
| `not-found`         | —                                    | a value        |
| `not-applicable`    | —                                    | a value        |
| `requires-document` | ≥1 open question                     | —              |
| `not-researched`    | —                                    | proposed facts |
| `unavailable`       | —                                    | —              |

`not-researched` is internal workspace state only. It is never returned as a
finding status; fields not yet researched are listed in `remainingFieldIds`.

Every supporting passage must reference a fact and a source **in the same
packet**, and every fact must cite a known source. Use
`parseResearchPacket` in the agent's own tests.

## 4. Wire it into the orchestration

The Workspace Lead (future ticket) assigns catalog rows to roles; today the
skeleton demonstrates the seam. Add the role to the planner's routing when
it lands, and record the assignment in `plan/task-status.json`.

## 5. Test

- allowlist validation (`tests/harness/tool-permissions.test.ts` pattern),
- one valid packet and one rejected packet for the role's domain,
- delegation-depth interactions if the role is launched by the Lead.

Run `pnpm test` — no live model calls; use `MockHarnessRuntime`
(`src/harness/mock-runtime.ts`) for orchestration tests.
