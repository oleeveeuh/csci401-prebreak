# Evidence

Evidence storage for the research pipeline. The workspace's evidence ledger
(`evidence/sources.jsonl`, `evidence-items.jsonl`, `claims.jsonl`,
`conflicts.jsonl`) is append-only JSONL; the schemas live in
`src/schemas/evidence.ts`.

## Ownership boundary (important)

Agents **propose** evidence inside their Research Packets. The canonical
ledger is controlled by deterministic evidence services (a future ticket):
adoption, deduplication, and conflict recording are never an agent decision.
This directory will hold those services and the ledger readers/writers.

## Conventions

- One JSON object per line, UTF-8, `\n`-terminated; append with a single
  atomic write per batch.
- Every record carries an id and an ISO timestamp.
- Nothing in this directory may import DeepSeek Harness packages.
