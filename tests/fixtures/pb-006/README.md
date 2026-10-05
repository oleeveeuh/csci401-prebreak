# PB-006 — Shared research-request and result fixtures

Reusable fixtures for the requested-field research engine, used by tests across the
repo to verify that the request and result schemas behave as expected on both valid
and deliberately malformed inputs.

Each fixture is one JSON file whose name encodes its subject (`request`, `result`,
or `internal-research-packet`), its validity (`valid` or `invalid`), and its intent
(`sponsor`, `synthetic-complete`, `dangling-source`, etc.). Valid fixtures must
pass the agreed validators; invalid fixtures must fail for the documented reason.

## Fixtures

### Valid requests

- **request-valid-sponsor.json** — the example research request from Aaron Cassar's
  September 23 Deliverable 3 contract package, unchanged. Omits `targetUnits` and a
  separate `projectType`, as the sponsor's example does. Source:
  `examples/sponsor/input.example.json`.
- **request-valid-no-documents.json** — the same subject and requested field set
  as the sponsor example, but with an empty `documents` array. Exercises the
  document-availability case where no supporting documents are supplied.

### Invalid requests

- **request-invalid-contract-version.json** — sets `version` to `999`. Should fail
  the `z.literal(1)` version check in `src/schemas/research-request.ts`.
- **request-invalid-unknown-field-id.json** — adds a `requestedFieldIds` entry
  (`fake.not_a_real_field`) that is not in the supplied 139-field catalog. Should
  fail catalog membership validation.

### Valid results

- **result-valid-sponsor-partial.json** — the example research result from Aaron's
  September 23 contract package, unchanged. Demonstrates `evidenced`, `conflicting`,
  `not-found`, and `requires-document` statuses with `services.water_capacity` left
  in `remainingFieldIds`. Source: `examples/sponsor/output.example.json`.
- **result-valid-synthetic-complete.json** — a clearly synthetic result for a
  three-field requested subset where every attempted field is resolved and
  `remainingFieldIds` is empty. Demonstrates a complete-coverage shape for tests
  that need one.
- **result-valid-conflicting-finding.json** — a minimal result whose only finding
  is a `conflicting` status for `land_use.base_zoning_code`, with two candidate
  values (R-4 and MU-2) from two authoritative city sources. Isolates the
  conflicting-finding shape for tests that need it on its own.

### Invalid results

- **result-invalid-dangling-source.json** — a finding cites a `sourceId` that is
  not in its patch's `sources` array. Should fail the `cites unknown source` check
  in `src/schemas/output.ts`.
- **result-invalid-wrong-value-kind.json** — an `evidenced` finding on
  `parcel.apn` (catalog `valueKind: text`) carries a `number` value. Should fail
  the `catalog expects` check in `src/schemas/output.ts`.
- **result-invalid-progress-mismatch.json** — `parcel.apn` appears in both
  `attemptedFieldIds` and `remainingFieldIds`. Should fail the
  `both attempted and remaining` check in `src/schemas/output.ts`.

### Internal Research Packets

Internal Research Packets are the team's workspace-internal format defined in
Deliverable 2, Section 3.6. Specialist agents produce them during a run; a
deterministic Evidence Merger maps them to the sponsor's public output vocabulary
before publication. These fixtures preserve examples of that internal shape and
document the expected public mapping so downstream work on PB-004's status
adapter has a reference.

- **internal-research-packet-supported.json** — a Land Use specialist packet with
  an internal `supported` fact for `parcel.apn`. Expected public mapping:
  internal `supported` → public `evidenced`, preserving `value` and `sourceIds`.
- **internal-research-packet-conflicting.json** — a Land Use specialist packet
  with an internal `conflicting` fact for `land_use.base_zoning_code`, carrying
  two candidate values from two authoritative sources. Expected public mapping:
  internal `conflicting` → public `conflicting`, preserving `candidates` and
  the union of their source references.

## Internal-to-public status mapping

| Internal status              | Public status (sponsor contract)                            |
| ---------------------------- | ----------------------------------------------------------- |
| `supported`                  | `evidenced`                                                 |
| `derived`                    | `derived`                                                   |
| `conflicting`                | `conflicting`                                               |
| `not-found`                  | `not-found`                                                 |
| `unavailable`                | `unavailable`                                               |
| `not-applicable`             | `not-applicable`                                            |
| `requires-customer-document` | `requires-document`                                         |
| `not-researched`             | not a public status; the field stays in `remainingFieldIds` |

PB-004 owns the authoritative mapping implementation. These fixtures are reference
material, not a validator.

## Provenance and limitations

The sponsor fixtures (`request-valid-sponsor.json`,
`result-valid-sponsor-partial.json`) preserve the JSON data from Aaron's September 23
Deliverable 3 contract package; fixture formatting may differ. The original files
in `examples/sponsor/` remain byte-for-byte protected. These fixtures use a fictional property ("100 Main Street,
Example, CA 90000") and fictional URLs under `.example.test`.

The synthetic fixtures (`result-valid-synthetic-complete.json`,
`result-valid-conflicting-finding.json`, `request-valid-no-documents.json`, and
both internal Research Packet files) are authored by the team to exercise shapes
not demonstrated by the sponsor example. They use the same fictional "City of
Example" scaffolding to avoid any suggestion of real-property evidence.

The sponsor's example request references a `Project description.pdf` whose
contents were not supplied. That document ID is preserved in the fixture as a
reference only; nothing in these fixtures depends on the document's contents, and
no fixture treats the document as available for reading.

## Executable verification

`tests/schemas/research-request.test.ts` checks the valid and invalid request
fixtures through the public intake APIs. `tests/schemas/pb-006-fixtures.test.ts`
checks all six result fixtures through `parseOutput`, verifies the specific
reason each malformed result fails, and checks that the two sponsor fixture
copies retain exactly the same parsed JSON data as the supplied examples.

These checks run in the normal test suite. Run tests only inside a sandbox.
The two internal Research Packet fixtures remain reference material; these
checks do not implement or verify the internal-to-public status adapter.
