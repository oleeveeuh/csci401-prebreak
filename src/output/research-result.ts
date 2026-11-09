/** PB-019: deterministic engine responses, not application dossier publication. */
import { z } from 'zod';
import {
  DossierPatch,
  LegacyDossierPatch,
  LegacyResearchOutput,
  parseLegacyOutput,
  parseOutput,
  ResearchOutput,
} from '../schemas/output.js';
import {
  InputBundleRelativePath,
  parseResearchRequest,
  RequestId,
} from '../schemas/research-request.js';
import { FieldCoverage } from '../schemas/field-coverage.js';
import { fieldCatalog, getField } from '../schemas/field-catalog.js';
import { coverageFieldLists } from '../orchestration/field-coverage.js';
import {
  artifactHash,
  canonicalJson,
  publishArtifactOnce,
  readArtifactBytes,
  readArtifactJson,
  readTaskContext,
} from '../orchestration/task-artifacts.js';

/** Prepared input, parameterized by the patch schema each variant validates against. */
const preparedResultsWith = (patch: typeof DossierPatch | typeof LegacyDossierPatch) =>
  z.strictObject({
    taskId: RequestId,
    summary: z.string().trim().min(1),
    dossierPatches: z.array(patch),
    supportingPaths: z.array(InputBundleRelativePath).default([]),
  });

export const PreparedResults = preparedResultsWith(DossierPatch);
export type PreparedResults = z.infer<typeof PreparedResults>;

/**
 * The output rules a build/read applies: the finalized contract for new
 * exports, or the provisional contract a `research-result-1` snapshot was
 * written with. Each variant pairs the output parser with the patch schema
 * the prepared input is validated against, so legacy snapshots are re-validated
 * under their own rules end to end.
 */
type OutputVariant = {
  parse: (input: unknown) => ResearchOutput;
  prepared: ReturnType<typeof preparedResultsWith>;
};
const FINAL_VARIANT: OutputVariant = {
  parse: parseOutput,
  prepared: preparedResultsWith(DossierPatch),
};
const LEGACY_VARIANT: OutputVariant = {
  parse: parseLegacyOutput as (input: unknown) => ResearchOutput,
  prepared: preparedResultsWith(LegacyDossierPatch),
};

/**
 * Pure builder. The caller must explicitly prepare findings, including
 * limitations. New assemblies always use the finalized output rules;
 * the legacy variant exists only so `research-result-1` snapshots can be
 * re-validated under the rules they were written with.
 */
export function buildResearchResult(
  requestInput: unknown,
  coverageInput: unknown,
  preparedInput: unknown,
): ResearchOutput {
  return buildResultIn(requestInput, coverageInput, preparedInput, FINAL_VARIANT);
}

/** The builder's task/coverage/citation checks, parameterized by output rules. */
function buildResultIn(
  requestInput: unknown,
  coverageInput: unknown,
  preparedInput: unknown,
  variant: OutputVariant,
): ResearchOutput {
  const request = parseResearchRequest(requestInput);
  const coverage = FieldCoverage.parse(coverageInput);
  const prepared = variant.prepared.parse(preparedInput);
  if (request.taskId !== coverage.taskId || request.taskId !== prepared.taskId)
    throw new Error('result task mismatch');
  if (coverage.catalog.id !== fieldCatalog.id || coverage.catalog.version !== fieldCatalog.version)
    throw new Error('coverage catalog mismatch');
  if (
    coverage.records.length !== request.requestedFieldIds.length ||
    coverage.records.some((record, i) => record.fieldId !== request.requestedFieldIds[i])
  )
    throw new Error('coverage must match requested scope in order');
  for (const record of coverage.records) {
    const field = getField(record.fieldId)!;
    if (field.domain !== record.domain || field.valueKind !== record.valueKind)
      throw new Error('coverage metadata mismatch');
  }
  const output = variant.parse({
    summary: prepared.summary,
    dossierPatches: prepared.dossierPatches,
    ...coverageFieldLists(coverage),
    supportingPaths: prepared.supportingPaths,
  });
  const facts = new Map(
    output.dossierPatches.flatMap((patch) =>
      patch.facts.map((fact) => [fact.fieldId, fact] as const),
    ),
  );
  for (const record of coverage.records) {
    const fact = facts.get(record.fieldId);
    if (
      (record.state === 'completed') !== (fact !== undefined) ||
      (fact && fact.status !== record.findingStatus)
    )
      throw new Error(`coverage/finding mismatch for ${record.fieldId}`);
  }
  const patchIds = new Set<string>();
  const sources = new Map<string, string>();
  for (const patch of output.dossierPatches) {
    if (patchIds.has(patch.id)) throw new Error(`duplicate patch ${patch.id}`);
    patchIds.add(patch.id);
    for (const source of patch.sources) {
      const bytes = canonicalJson(source);
      if (sources.has(source.id) && sources.get(source.id) !== bytes)
        throw new Error(`source identity collision: ${source.id}`);
      sources.set(source.id, bytes);
    }
  }
  if (new Set(output.supportingPaths).size !== output.supportingPaths.length)
    throw new Error('duplicate supporting path');
  canonicalJson(output);
  return output;
}

const snapshotBase = {
  taskId: RequestId,
  requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  coverage: FieldCoverage,
};

/**
 * Snapshot envelopes. `research-result-1` is the provisional PB-019 format
 * (kept readable, never rewritten); `research-result-2` carries the finalized
 * finalized output rules. Both are team storage formats; the stakeholder's
 * external contract stays at version 1 (ADR: docs/adr/0001-output-contract.md).
 * A new version registers exactly once, here.
 */
const ResultSnapshotV1 = z.strictObject({
  formatVersion: z.literal('research-result-1'),
  ...snapshotBase,
  output: LegacyResearchOutput,
});
const ResultSnapshotV2 = z.strictObject({
  formatVersion: z.literal('research-result-2'),
  ...snapshotBase,
  output: ResearchOutput,
});
const ResultSnapshot = z.discriminatedUnion('formatVersion', [ResultSnapshotV1, ResultSnapshotV2]);
const KNOWN_FORMAT_VERSIONS: ReadonlySet<string> = new Set(
  ResultSnapshot.options.map((option) => option.shape.formatVersion.value),
);

/**
 * Save against current persisted coverage; older immutable exports stay
 * readable. Identical inputs reproduce identical bytes at the same path, so
 * a repeated save is reported via `repeated` instead of accumulating
 * duplicate artifacts; earlier exports are never overwritten.
 */
export function saveResearchResult(workspacePath: string, preparedInput: unknown) {
  const prepared = PreparedResults.parse(preparedInput);
  const { root, request } = readTaskContext(workspacePath, prepared.taskId);
  const coverage = FieldCoverage.parse(readArtifactJson(root, 'coverage/field-coverage.json'));
  const output = buildResearchResult(request, coverage, prepared);
  for (const path of output.supportingPaths) readArtifactBytes(root, path);
  const snapshot = ResultSnapshotV2.parse({
    formatVersion: 'research-result-2',
    taskId: request.taskId,
    requestSha256: artifactHash(canonicalJson(request)),
    coverage,
    output,
  });
  const bytes = canonicalJson(snapshot);
  const relativePath = `output/research-result-${artifactHash(bytes)}.json`;
  const { path, repeated } = publishArtifactOnce(root, relativePath, bytes);
  return { path, relativePath, output, repeated };
}

/**
 * Explicit snapshot reader; validates its content hash and historical
 * coverage. The envelope's `formatVersion` selects the validation contract:
 * `research-result-1` snapshots are judged by the provisional rules they
 * were written with, `research-result-2` by the finalized rules — a legacy
 * snapshot is never upgraded, rewritten, or silently reinterpreted. The
 * returned static type describes the finalized shape; a legacy snapshot's
 * contents are only legacy-validated, so consumers must not rely on
 * collection element types for `research-result-1` data.
 */
export function readResearchResult(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): ResearchOutput {
  const { root, request } = readTaskContext(workspacePath, taskId);
  const match = /^output\/research-result-([a-f0-9]{64})\.json$/.exec(relativePath);
  if (!match) throw new Error('invalid result snapshot path');
  const bytes = readArtifactBytes(root, relativePath);
  if (artifactHash(bytes) !== match[1]) throw new Error('result snapshot hash mismatch');
  const parsed: unknown = JSON.parse(bytes.toString('utf8'));
  const formatVersion =
    typeof parsed === 'object' && parsed !== null && 'formatVersion' in parsed
      ? (parsed as { formatVersion: unknown }).formatVersion
      : undefined;
  if (typeof formatVersion !== 'string' || !KNOWN_FORMAT_VERSIONS.has(formatVersion))
    throw new Error('unknown result snapshot format version');
  const snapshot = ResultSnapshot.parse(parsed);
  if (snapshot.taskId !== taskId || snapshot.requestSha256 !== artifactHash(canonicalJson(request)))
    throw new Error('result snapshot request mismatch');
  const output = buildResultIn(
    request,
    snapshot.coverage,
    {
      taskId,
      summary: snapshot.output.summary,
      dossierPatches: snapshot.output.dossierPatches,
      supportingPaths: snapshot.output.supportingPaths,
    },
    snapshot.formatVersion === 'research-result-1' ? LEGACY_VARIANT : FINAL_VARIANT,
  );
  if (canonicalJson(output) !== canonicalJson(snapshot.output))
    throw new Error('saved result partition mismatch');
  for (const path of output.supportingPaths) readArtifactBytes(root, path);
  return output;
}
