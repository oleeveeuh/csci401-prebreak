# Output

Output compilation: turning verified evidence into the workspace's
`output/candidate.json` and `output/final.json`. This is a deterministic,
schema-validated compilation step (a future ticket); agents never write
output files directly.

## Pipeline position

1. Research produces packets and evidence (agents, future tickets).
2. Verification and judging approve evidence (future tickets).
3. **This module** compiles approved evidence into the output documents.
4. Audit records everything in `audit/audit-draft.json`.

## Conventions

- Output documents validate against the schemas in `src/schemas/`.
- Compilation is deterministic given the same approved evidence.
- Nothing in this directory may import DeepSeek Harness packages.
