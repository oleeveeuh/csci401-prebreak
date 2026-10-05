# Calculations

Deterministic calculations (setback arithmetic, fee formulas, unit counts)
live here. These are pure functions with typed inputs and outputs and pinned
unit tests; they are the "deterministic calculators" the research pipeline
calls instead of letting a model do arithmetic.

## Rules

- Pure and deterministic: no clock, no randomness, no network, no model.
- Units are explicit in input and output types; never a bare number.
- Every calculation is re-runnable by the verification stage from cited
  inputs, so keep inputs small and serializable.
- Wrap each calculation as a `TypedTool` (see `src/tools/README.md`) when an
  agent needs to call it.
- Nothing in this directory may import DeepSeek Harness packages.
