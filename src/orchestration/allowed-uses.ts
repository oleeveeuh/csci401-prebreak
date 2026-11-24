/**
 * PB-059: standards.allowed_uses from the zone's column of the ordinance's use
 * table, read by code. Each allowed use is one evidence item citing its page and
 * row, so the finding rules merge them into one list and verification checks
 * every item on its own. No model reads the table: its text extraction loses the
 * columns (see src/documents/use-table.ts).
 */
import { readEvidenceStore, evidenceRecordId } from '../evidence/store.js';
import {
  useTableColumnFor,
  useTableItem,
  useTableLocator,
  useTableRowText,
  type LoadedUseTable,
} from '../documents/use-table.js';
import { ingestResearchBatch } from './packet-ingestion.js';

export const ALLOWED_USES_FIELD = 'standards.allowed_uses';

export type UseTableIngestion =
  | { kind: 'ingested'; column: string; evidenceIds: string[] }
  | { kind: 'idempotent'; column: string; evidenceIds: string[] }
  | { kind: 'skipped'; reason: string };

/**
 * Write one evidence item per use allowed in the district's column. Refuses
 * the whole list when the table reading has any refusal, since a list with a
 * row missing would still read as complete. The items cite the source PB-029
 * already recorded for the same saved document, so the output's sources hold
 * one entry for the ordinance.
 */
export function ingestUseTable(
  workspacePath: string,
  taskId: string,
  table: LoadedUseTable,
  zoningDistricts: readonly string[],
): UseTableIngestion {
  const { spec, reading } = table;
  if (zoningDistricts.length !== 1) {
    return {
      kind: 'skipped',
      reason: `${zoningDistricts.length} zoning districts for the site; a use list is read for exactly one`,
    };
  }
  const district = zoningDistricts[0]!;
  const column = useTableColumnFor(district, spec.columns);
  if (column === undefined) {
    return {
      kind: 'skipped',
      reason: `zoning district ${district} has no column in ${spec.title} (${spec.columns.join(', ')})`,
    };
  }
  if (reading.refusals.length > 0) {
    return {
      kind: 'skipped',
      reason: `${spec.title} could not be read in full: ${reading.refusals.slice(0, 3).join('; ')}`,
    };
  }

  const store = readEvidenceStore(workspacePath, taskId);
  const documentSources = new Set(
    store.sources
      .filter((source) => source.citation.includes(`sha256:${table.sha256}`))
      .map((source) => source.sourceId),
  );
  const quotation = store.evidence.find(
    (item) =>
      item.subjectId === ALLOWED_USES_FIELD &&
      item.fact.derivation === 'direct-source-quotation' &&
      documentSources.has(item.fact.sourceId),
  );
  if (quotation === undefined) {
    return {
      kind: 'skipped',
      reason: `no PB-029 quotation of the saved ordinance (sha256 ${table.sha256}) for ${ALLOWED_USES_FIELD} to cite`,
    };
  }

  const allowed = reading.rows.flatMap((row) => {
    const value = useTableItem(row, column, spec);
    return value === undefined ? [] : [{ row, value }];
  });
  if (allowed.length === 0) {
    return { kind: 'skipped', reason: `${spec.title} allows no use under ${column}` };
  }

  const known = new Set(store.evidence.map((item) => item.evidenceId));
  const evidence = allowed.map(({ row, value }) => {
    const locator = useTableLocator(spec, row, column);
    const factId = evidenceRecordId('fact', taskId, {
      fieldId: ALLOWED_USES_FIELD,
      recordId: table.recordId,
      sha256: table.sha256,
      locator,
      value,
    });
    return {
      evidenceId: evidenceRecordId('evidence', taskId, { factId }),
      subjectId: ALLOWED_USES_FIELD,
      fact: {
        factId,
        value,
        supportingPassage: useTableRowText(spec, row),
        supportingLocator: locator,
        sourceId: quotation.fact.sourceId,
        claimType: 'regulatory-standard' as const,
        derivation: 'source-extracted-value' as const,
      },
      confidence: 'high' as const,
      confidenceRationale: `Read by code from the ${column} column of ${spec.title} by text position on page ${row.page}.`,
      recordedAt: quotation.recordedAt,
    };
  });
  const evidenceIds = evidence.map((item) => item.evidenceId);
  const fresh = evidence.filter((item) => !known.has(item.evidenceId));
  if (fresh.length === 0) return { kind: 'idempotent', column, evidenceIds };
  ingestResearchBatch(workspacePath, taskId, {
    kind: 'stage-proposals',
    proposals: { taskId, evidence: fresh },
  });
  return { kind: 'ingested', column, evidenceIds };
}
