# PB-003 validation and review handoff

Validated September 27, 2026 (Los Angeles), on `feat/pb-003-research-request`,
based on `dbe9674` from `fix/project-input-contract`. All checks and the intake
demonstration ran inside the existing workspace sandbox. No live model calls
or tests outside the sandbox were used.

| Check                                                   | Outcome                                                                                                                                    |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| New request/workspace tests                             | 40 passed                                                                                                                                  |
| Combined new and legacy input/workspace/mock-lead tests | 112 passed across 5 files                                                                                                                  |
| Full suite                                              | 175 passed, 2 failed across 11 files                                                                                                       |
| Typecheck, lint, formatting, production build           | Passed                                                                                                                                     |
| Sponsor request example                                 | Created an inspectable `research-engine-1` workspace with unchanged task identity, notes, APN, five requested IDs, and document references |
| Supplied JSON provenance                                | SHA-256 checks confirmed both committed JSON copies match the supplied input and catalog files byte-for-byte                               |
| Diff whitespace check                                   | Passed                                                                                                                                     |

The two full-suite failures are the same existing process-launch checks in
`verify-installation.test.ts`: headless-profile boot and full real-installation
verification. Both report launch exit `-1`; an earlier sandbox child-process
probe established `EPERM`. These failures were not removed, skipped, or rerun
outside the sandbox. Full-suite validation is therefore not green.

The focused tests cover exact sponsor-request acceptance, no legacy unit/type/ID
requirements, optional/unknown subject information, opaque prior-findings
preservation, catalog membership, malformed/duplicate IDs, document references,
requested-field scope, no-overwrite behavior, safe task directory naming, and
rejection of incomplete/wrong-format workspaces. The old input/workspace tests
also pass without changes.

The example retains all five fields as remaining and zero as attempted. Resolved
site facts remain null and the missing PDF remains only a reference. It does not
perform research, extract text, validate prior findings, export sponsor results,
or demonstrate resume.

## Review and integration still needed

- Publish this feature branch and review it against the team branch. It includes
  the earlier input correction if that correction has not already been merged.
- Agree `RequestedFieldLookup` with the PB-005 owner and replace the temporary
  membership bridge with the fully validated catalog loader. Do not count PB-005
  as completed by this work.
- Use the persisted-file table in [the request contract](research-request.md)
  for downstream document-ingestion, research-state, and result-export handoffs.
- Confirm the documented provisional input choices, especially a nonempty
  prior-findings example, minimum parcel locator, and document-path delivery.
- Run the remaining harness checks in a sandbox that supports the required
  restricted child processes before calling the entire suite passing.

Publication, teammate review, merge, and sponsor approval have not occurred as
part of this implementation. The branch is prepared locally for review.
