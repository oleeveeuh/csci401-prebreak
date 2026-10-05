# Sponsor intake examples

`input.example.json`, `output.example.json`, and `site-dossier-catalog.v1.json` are copied from the
research-engine contract attached to Aaron Cassar's September 23, 2026 email
about Deliverable 3. The property is fictional. The catalog contains 139 real
contract field IDs; these are not the older two-row development fixture.

The referenced `Project description.pdf` was not included in that package.
Intake preserves its reference without claiming that the file exists or was
read. No example URL should be treated as a research source.

After building, run `corepack pnpm workspace:research-example` **inside a
sandbox** for an offline, credential-free intake demonstration. Each default
run creates a new directory under `tmp/`; it never deletes an earlier workspace.
See [the request contract](../../docs/research-request.md) for behavior, the
PB-005 integration, provisional decisions, and limitations.
