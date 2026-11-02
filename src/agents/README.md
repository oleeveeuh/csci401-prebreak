# Agents

Specialist agents live here. An agent is a **role**: a system prompt, a tool
allowlist (`src/harness/tool-permissions.ts`), a delegation depth, and the
schema of the structured result it must return (`ResearchPacket`).

## Rules every agent follows

- Agents **propose** facts; they never own the canonical evidence ledger.
  A later deterministic service adopts or rejects proposals
  (`src/schemas/research-packet.ts` documents the invariants).
- Agents run at delegation depth 1, launched only by the Workspace Lead.
  Deeper delegation is refused by the budget controller and the adapter.
- Agent output must parse as a schema-valid packet. A packet whose
  `resolutionStatus` is `evidenced` without sources fails validation.

## How to add a specialist agent

1. Add the role to `KnownRoles` in `src/harness/tool-permissions.ts` and give
   it a tool allowlist (delegation tools are rejected for non-lead roles).
2. Create `src/agents/<role>.ts` exporting the role's system prompt and any
   result post-processing helpers.
3. Add tests under `tests/` covering the allowlist and any new validation.
4. Document the role in `docs/adding-an-agent.md` style: purpose, inputs,
   outputs, limitations.

Current bounded specialist roles are `document-researcher` (PB-035),
`site-parcel-researcher` (PB-031), and `planning-history-researcher` (PB-036).
Each returns a structured reply and leaves every write to deterministic parent
orchestration.

Nothing in this directory may import DeepSeek Harness packages; agents run
through the `HarnessRuntime` interface (`src/harness/types.ts`) only.
