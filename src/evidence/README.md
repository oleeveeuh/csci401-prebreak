# Proposed evidence store

PB-021 implements task-scoped immutable transactions in `store.ts`, plus an
explicit caller-supplied conversion in `prepare-output.ts`. See
[API, atomicity, limitations and demo](../../docs/evidence-store.md).
The existing contracts remain in `src/schemas/evidence.ts` and
`src/schemas/research-packet.ts`.

## Ownership boundary (important)

Agents **propose** evidence. Deterministic storage validates identities and
references; it does not adopt proposals as verified facts. Explicit preparations
retain their rationale and typed mappings. Research and verification services
remain future work.

## Conventions

- PB-010 uses immutable transaction JSON, not the legacy format-2 JSONL plan.
- Publication never replaces earlier evidence; see the documented lock policy.
- Nothing in this directory may import DeepSeek Harness packages.
