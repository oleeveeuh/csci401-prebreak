/** PB-019: deterministic engine responses, not application dossier publication. */
import { z } from 'zod';
import { DossierPatch, parseOutput, ResearchOutput } from '../schemas/output.js';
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
  publishArtifact,
  readArtifactBytes,
  readArtifactJson,
  readTaskContext,
} from '../orchestration/task-artifacts.js';

export const PreparedResults = z.strictObject({
  taskId: RequestId,
  summary: z.string().trim().min(1),
  dossierPatches: z.array(DossierPatch),
  supportingPaths: z.array(InputBundleRelativePath).default([]),
});
export type PreparedResults = z.infer<typeof PreparedResults>;

/** Pure builder. The caller must explicitly prepare findings, including limitations. */
export function buildResearchResult(
  requestInput: unknown,
  coverageInput: unknown,
  preparedInput: unknown,
): ResearchOutput {
  const request = parseResearchRequest(requestInput);
  const coverage = FieldCoverage.parse(coverageInput);
  const prepared = PreparedResults.parse(preparedInput);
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
  const output = parseOutput({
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
    for (const fact of patch.facts) {
      if (fact.status === 'conflicting') {
        const cited = new Set(fact.candidates.flatMap((candidate) => candidate.sourceIds));
        if (
          new Set(fact.sourceIds).size !== cited.size ||
          fact.sourceIds.some((id) => !cited.has(id))
        )
          throw new Error('conflict sourceIds must retain all candidate citations');
      } else if (fact.candidates.length) throw new Error('candidates require conflicting status');
    }
  }
  if (new Set(output.supportingPaths).size !== output.supportingPaths.length)
    throw new Error('duplicate supporting path');
  canonicalJson(output);
  return output;
}

const ResultSnapshot = z.strictObject({
  formatVersion: z.literal('research-result-1'),
  taskId: RequestId,
  requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  coverage: FieldCoverage,
  output: ResearchOutput,
});

/** Save against current persisted coverage; older immutable exports stay readable. */
export function saveResearchResult(workspacePath: string, preparedInput: unknown) {
  const prepared = PreparedResults.parse(preparedInput);
  const { root, request } = readTaskContext(workspacePath, prepared.taskId);
  const coverage = FieldCoverage.parse(readArtifactJson(root, 'coverage/field-coverage.json'));
  const output = buildResearchResult(request, coverage, prepared);
  for (const path of output.supportingPaths) readArtifactBytes(root, path);
  const snapshot = ResultSnapshot.parse({
    formatVersion: 'research-result-1',
    taskId: request.taskId,
    requestSha256: artifactHash(canonicalJson(request)),
    coverage,
    output,
  });
  const bytes = canonicalJson(snapshot);
  const relativePath = `output/research-result-${artifactHash(bytes)}.json`;
  const path = publishArtifact(root, relativePath, bytes);
  return { path, relativePath, output };
}

/** Explicit snapshot reader; validates its content hash and historical coverage. */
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
  const snapshot = ResultSnapshot.parse(JSON.parse(bytes.toString('utf8')));
  if (snapshot.taskId !== taskId || snapshot.requestSha256 !== artifactHash(canonicalJson(request)))
    throw new Error('result snapshot request mismatch');
  const output = buildResearchResult(request, snapshot.coverage, {
    taskId,
    summary: snapshot.output.summary,
    dossierPatches: snapshot.output.dossierPatches,
    supportingPaths: snapshot.output.supportingPaths,
  });
  if (canonicalJson(output) !== canonicalJson(snapshot.output))
    throw new Error('saved result partition mismatch');
  for (const path of output.supportingPaths) readArtifactBytes(root, path);
  return output;
}
