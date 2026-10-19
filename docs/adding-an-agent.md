# Adding a specialist agent

A specialist agent is a **role**: a system prompt, an explicit tool
allowlist, a delegation depth of exactly 1, and a schema-valid output
contract. "Specialist" and "Case Scout" are **categories**, not role IDs —
map the new concrete role into its category via `ROLE_CATEGORY`.

## 1. Register the role and its allowlist

Edit `src/harness/tool-permissions.ts`:

- add the role to `KnownRoles`,
- map it in `ROLE_CATEGORY` (`specialist`, `case-scout`, `audit`,
  `verification`, or `workspace-lead`),
- add a `RoleToolPolicy` entry to `defaultRoleToolPolicies()`.

Rules enforced by validation and the permission gate (see
[tool-permissions.md](tool-permissions.md)):

- only `workspace-lead` may hold a delegation tool (`subagent`, `subagent_fork`,
  `workflow`, or `ralph`; see `DELEGATION_TOOLS`), and every launch goes through
  `launchSpecialist` ([delegation depth](delegation-depth.md)),
- no role other than the Lead may hold raw filesystem or shell tools
  (`write`, `edit`, `str_replace_editor`, `bash`) — writes go through the
  typed, area-constrained tools in `src/tools/`,
- `audit` holds read-only tools only, enforced even against hand-built tables,
- canonical-write tools are grantable to no role,
- every role needs at least one tool, and anything unlisted is denied by
  default.

```ts
{
  role: 'floodplain-scout',
  tools: ['read', 'web_search', 'web_fetch', 'write_scout_findings'],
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
