# Engine results

PB-019 implements deterministic engine response assembly in `research-result.ts`.
See [the API and fixture demo](../../docs/research-result-export.md). Prebreak
owns final dossier assembly and publication. Prepared findings do not become
verified merely by passing validation.

## Pipeline position

Callers prepare findings and explicit source metadata. This module validates
them against the request and coverage and optionally saves immutable snapshots.
Research, verification, judging and publication are separate responsibilities.

## Conventions

- Output documents validate against the schemas in `src/schemas/`.
- Compilation is deterministic given the same approved evidence.
- Nothing in this directory may import DeepSeek Harness packages.
