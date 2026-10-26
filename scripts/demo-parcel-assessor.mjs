/** PB-025 parcel assessor lookup synthetic workflow demonstration. Execute only inside a sandbox. */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import console from 'node:console';
import { lookupParcelAssessor } from '../dist/orchestration/parcel-assessor.js';
import { normalizeSubjectLocation } from '../dist/orchestration/subject-location.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import { buildDocumentManifestFromDocuments } from '../dist/orchestration/document-manifest.js';
import { appendEvidence, readEvidenceStore } from '../dist/evidence/store.js';
import { fixtureJurisdictionResolver } from './fixture-jurisdictions.mjs';
import { fixtureAssessorResolver } from './fixture-assessor.mjs';

mkdirSync(resolve('tmp'), { recursive: true });

const FIELDS = [
  'parcel.apn',
  'parcel.assessor_id',
  'parcel.situs_address',
  'parcel.city',
  'parcel.zip_code',
  'parcel.county',
  'parcel.state',
  'parcel.gross_acres',
  'parcel.net_acres',
  'parcel.current_use',
  'ownership.vesting_owner',
  'ownership.owner_type',
  'ownership.mail_address',
  'ownership.title_vesting',
  'assessment.land_value',
  'assessment.improvement_value',
  'assessment.total_value',
  'assessment.year',
  'assessment.tax_amount',
  'assessment.tax_status',
  'transfer.last_date',
  'transfer.last_price',
  'parcel.location',
  'jurisdiction.planning_agency',
];

const CLOCK = { retrievedOn: '2026-10-18' };

async function runMode(label, mode) {
  const taskId = `demo-pa-${mode}`;
  const bundleDir = mkdtempSync(join(resolve('tmp'), `pa-bundle-${mode}-`));
  const wsDir = mkdtempSync(join(resolve('tmp'), `pa-ws-${mode}-`));

  const request = {
    version: 1,
    taskId,
    objective: `PB-025 demo: ${label}`,
    subject: {
      apn: '0123-456-789',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: {},
    requestedFieldIds: FIELDS,
    existingFindings: [],
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId, documents: [] }, bundleDir);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(request, built.manifest, wsDir);
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  const workspacePath = ws.workspacePath;

  // PB-024: normalize subject location.
  const location = await normalizeSubjectLocation(workspacePath, taskId, {
    resolver: fixtureJurisdictionResolver(),
    ...CLOCK,
  });
  appendEvidence(workspacePath, location.proposals);

  // PB-025: assessor lookup.
  const outcome = await lookupParcelAssessor(workspacePath, taskId, {
    resolver: fixtureAssessorResolver(mode),
    locationPath: location.relativePath,
    ...CLOCK,
  });

  const store = readEvidenceStore(workspacePath, taskId);

  console.log(`\n=== ${label} (mode: ${mode}) ===`);
  console.log(`  artifact: ${outcome.relativePath}`);
  console.log(`  repeated: ${outcome.repeated}`);
  console.log(`  result kind: ${outcome.result.kind}`);

  if (outcome.result.kind === 'found') {
    console.log(`  sources: ${outcome.proposals.sources.length}`);
    console.log(`  evidence items: ${outcome.proposals.evidence.length}`);
    console.log(`  ConflictRecords: ${outcome.proposals.conflicts.length}`);
    console.log(
      `  outOfScope: ${outcome.result.outOfScope.map((e) => e.fieldId).join(', ') || '(none)'}`,
    );
    for (const c of outcome.result.conflicts) {
      console.log(`  conflict: ${c.fieldId} inStore=${c.inStore} — ${c.description}`);
    }
  } else if (outcome.result.kind === 'ambiguous') {
    console.log(`  candidates: ${outcome.result.candidates.map((c) => c.id).join(', ')}`);
  } else if (outcome.result.kind === 'not-found') {
    console.log(`  searchNote: ${outcome.result.searchNote}`);
  } else if (outcome.result.kind === 'unavailable') {
    console.log(`  reason: ${outcome.result.reason}`);
  }

  console.log(`  total evidence in store: ${store.evidence.length}`);
  console.log(`  total conflicts in store: ${store.conflicts.length}`);
}

await runMode('Single source, all fields', 'found');
await runMode('Ambiguous multi-match', 'ambiguous');
await runMode('No parcel found', 'not-found');
await runMode('Assessor system unavailable', 'unavailable');
await runMode('Two sources conflict on gross_acres', 'conflict');
await runMode('Assessor situs disagrees with PB-024', 'pb024-conflict');

console.log('\nDemo complete. All artifacts written to tmp/.');
