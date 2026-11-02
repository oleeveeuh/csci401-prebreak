/** Explicit caller-supplied interpretation: no string-to-typed-value guessing. */
import { z } from 'zod';
import { Finding, FindingValue } from '../schemas/finding.js';
import { Id } from '../schemas/project-input.js';
import { AuthoritySearch, DossierPatch, parseOutput } from '../schemas/output.js';
import {
  artifactHash,
  canonicalJson,
  publishArtifact,
  readTaskContext,
} from '../orchestration/task-artifacts.js';
import { readEvidenceStore } from './store.js';

export const FindingDecision = z.strictObject({
  finding: Finding,
  evidenceIds: z.array(Id),
  packetIds: z.array(Id),
  valueMappings: z.array(z.strictObject({ evidenceId: Id, value: FindingValue })),
  rationale: z.string().trim().min(1),
});
const Preparation = z.strictObject({ patchId: Id, decisions: z.array(FindingDecision).min(1) });

/** Returns PB-019-compatible patches/paths; caller supplies summary and completes coverage separately. */
export function prepareEvidenceOutput(workspacePath: string, taskId: string, input: unknown) {
  const { root, request } = readTaskContext(workspacePath, taskId);
  const preparation = Preparation.parse(input);
  const state = readEvidenceStore(root, taskId);
  const items = new Map(state.evidence.map((item) => [item.evidenceId, item]));
  const packets = new Map(state.packets.map((packet) => [packet.packetId, packet]));
  const metadata = new Map(state.exportSources.map((source) => [source.sourceId, source.output]));
  const sourceIds = new Set<string>();
  // Authority searches are carried verbatim from the packets cited by this
  // patch's decisions (ADR: docs/adr/0001-output-contract.md). Every cited
  // packet belongs to a requested field, so no unrequested context is
  // included. Entries have no identity of their own: equal entries collapse,
  // and the array is sorted by canonical JSON so the patch is deterministic
  // regardless of decision order. `authorityLevel` is never set here — no
  // level is inferred from a classification or jurisdiction.
  const authoritySearches = new Map<string, z.infer<typeof AuthoritySearch>>();
  for (const decision of preparation.decisions) {
    const finding = decision.finding;
    if (!request.requestedFieldIds.includes(finding.fieldId))
      throw new Error('finding outside requested scope');
    const allowedSources = new Set<string>();
    for (const id of decision.evidenceIds) {
      const item = items.get(id);
      if (!item || item.subjectId !== finding.fieldId)
        throw new Error('finding evidence reference mismatch');
      allowedSources.add(item.fact.sourceId);
    }
    for (const id of decision.packetIds) {
      const packet = packets.get(id);
      if (!packet || packet.catalogRowId !== finding.fieldId)
        throw new Error('finding packet reference mismatch');
      for (const source of packet.sources) allowedSources.add(source.sourceId);
      for (const entry of packet.authoritiesSearched) {
        const search = AuthoritySearch.parse({
          name: entry.name,
          query: entry.query,
          found: entry.found,
          // Jurisdiction is optional upstream: absent stays absent, because an
          // explicit `undefined` would survive parsing and break canonical
          // serialization. The classification is required upstream and is
          // carried verbatim.
          ...(entry.jurisdiction === undefined ? {} : { jurisdiction: entry.jurisdiction }),
          authority: entry.authority,
        });
        authoritySearches.set(canonicalJson(search), search);
      }
    }
    if (!decision.evidenceIds.length && !decision.packetIds.length)
      throw new Error('finding needs explicit evidence or packet provenance');
    const mapped = new Map(decision.valueMappings.map((m) => [m.evidenceId, m.value]));
    if (
      mapped.size !== decision.valueMappings.length ||
      decision.valueMappings.some((m) => !decision.evidenceIds.includes(m.evidenceId))
    )
      throw new Error('invalid typed evidence mapping');
    const conflicts = state.conflicts.filter((conflict) => conflict.subjectId === finding.fieldId);
    if (conflicts.length && finding.status !== 'conflicting')
      throw new Error('stored conflicts cannot be silently resolved by export');
    if (finding.status === 'evidenced' || finding.status === 'conflicting') {
      if (!decision.evidenceIds.length || mapped.size !== new Set(decision.evidenceIds).size)
        throw new Error('every selected evidence item needs an explicit typed value');
      const candidates =
        finding.status === 'conflicting'
          ? finding.candidates
          : [{ value: finding.value, sourceIds: finding.sourceIds }];
      for (const conflict of conflicts)
        for (const id of conflict.evidenceIds)
          if (!mapped.has(id)) throw new Error('export omits stored conflicting evidence');
      for (const [id, value] of mapped)
        if (
          !candidates.some(
            (candidate) =>
              canonicalJson(candidate.value) === canonicalJson(value) &&
              candidate.sourceIds.includes(items.get(id)!.fact.sourceId),
          )
        )
          throw new Error('typed evidence omitted from finding candidates');
      for (const candidate of candidates)
        for (const sourceId of candidate.sourceIds)
          if (
            !decision.valueMappings.some(
              (m) =>
                items.get(m.evidenceId)!.fact.sourceId === sourceId &&
                canonicalJson(m.value) === canonicalJson(candidate.value),
            )
          )
            throw new Error('candidate/value lacks mapped evidence support');
      if (finding.status === 'conflicting') {
        const union = new Set(finding.candidates.flatMap((candidate) => candidate.sourceIds));
        if (
          union.size !== new Set(finding.sourceIds).size ||
          finding.sourceIds.some((id) => !union.has(id))
        )
          throw new Error('conflict citation union mismatch');
      }
    } else {
      if (decision.valueMappings.length || finding.candidates.length)
        throw new Error('non-value preparation must not hide candidate values');
      if (
        finding.status !== 'derived' &&
        !decision.packetIds.some((id) => packets.get(id)!.resolutionStatus === finding.status)
      )
        throw new Error('limitation needs a matching explicitly recorded packet');
    }
    for (const id of [...finding.sourceIds, ...finding.candidates.flatMap((c) => c.sourceIds)]) {
      if (!allowedSources.has(id))
        throw new Error('finding cites a source outside its selected evidence');
      if (!metadata.has(id)) throw new Error(`missing explicit public source metadata: ${id}`);
      sourceIds.add(id);
    }
  }
  // Decorate-sort-undecorate: each entry's canonical form is computed once,
  // and the sorted values are the already-parsed searches.
  const authoritySearchEntries = [...authoritySearches.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const patch = DossierPatch.parse({
    id: preparation.patchId,
    facts: preparation.decisions.map((d) => d.finding),
    sources: [...sourceIds].sort().map((id) => metadata.get(id)!),
    // Reserved by the sponsor format, never defined by it: always empty.
    controls: [],
    authoritySearches: authoritySearchEntries.map(([, search]) => search),
  });
  parseOutput({
    summary: 'Prepared evidence mapping; not independent verification.',
    dossierPatches: [patch],
    attemptedFieldIds: patch.facts.map((f) => f.fieldId),
    remainingFieldIds: request.requestedFieldIds.filter(
      (id) => !patch.facts.some((f) => f.fieldId === id),
    ),
    supportingPaths: [],
  });
  const bytes = canonicalJson({
    formatVersion: 'evidence-preparation-1',
    taskId,
    stateSha256: artifactHash(canonicalJson(state)),
    decisions: preparation.decisions,
    patch,
  });
  const relativePath = `evidence/prepared-${artifactHash(bytes)}.json`;
  publishArtifact(root, relativePath, bytes);
  return { taskId, dossierPatches: [patch], supportingPaths: [relativePath] };
}
