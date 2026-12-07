/**
 * Fixed rules that turn stored evidence into finding decisions for
 * prepareEvidenceOutput. They only cover fields with value evidence:
 * agreeing values become `evidenced`, disagreeing values or a stored conflict
 * become `conflicting` with every candidate kept. Anything else is skipped
 * with a reason and stays remaining; a limitation status (not-found,
 * unavailable, ...) needs an explicit research packet, which these rules
 * never invent.
 */
import { FindingValue, type Finding } from '../schemas/finding.js';
import { getField, type ValueKind } from '../schemas/field-catalog.js';
import type { EvidenceItem } from '../schemas/evidence.js';
import type { ResearchPacket } from '../schemas/research-packet.js';
import { canonicalJson } from '../orchestration/task-artifacts.js';
import {
  NORMALIZED_STANDARDS_FIELDS,
  normalizeDevelopmentStandard,
} from '../calculations/standards-normalize.js';
import type { EvidenceState } from './store.js';

export type RuleDecision = {
  finding: Finding;
  evidenceIds: string[];
  packetIds: string[];
  valueMappings: { evidenceId: string; value: FindingValue }[];
  rationale: string;
};

export type SkippedField = { fieldId: string; reason: string };

export interface FindingRuleOptions {
  /**
   * Evidence the rules must not read as a field value, with why. PB-029
   * quotations are the main case: a quoted ordinance is not a field value
   * until PB-032/PB-033 interpret it.
   */
  exclude?: { evidenceIds: ReadonlySet<string>; reason: string };
}

// PB-024's proposals carry no conflicts array.
type ProposalBatch = {
  evidence: EvidenceItem[];
  conflicts?: EvidenceState['conflicts'];
};

/**
 * Drop evidence and conflicts for fields the request didn't ask for, so a
 * stage that over-proposes can't make the store reject the whole batch.
 * Facts and sources stay; the store accepts facts without evidence.
 */
export function limitToRequested<T extends ProposalBatch>(
  batch: T,
  requestedFieldIds: readonly string[],
): { batch: T; droppedFieldIds: string[] } {
  const requested = new Set(requestedFieldIds);
  const evidence = batch.evidence.filter((item) => requested.has(item.subjectId));
  const droppedFieldIds = sorted(
    batch.evidence.filter((item) => !requested.has(item.subjectId)).map((item) => item.subjectId),
  );
  if (batch.conflicts === undefined) return { batch: { ...batch, evidence }, droppedFieldIds };
  const conflicts = batch.conflicts.filter((conflict) => requested.has(conflict.subjectId));
  return { batch: { ...batch, evidence, conflicts }, droppedFieldIds };
}

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
};

// PROVISIONAL(Q2): non-text shapes follow the stages' serialized-string
// convention (numbers as numerals, lists/ranges/locations as JSON) and the
// guessed FindingValue shapes.
export function toFindingValue(
  kind: ValueKind,
  fact: Pick<EvidenceItem['fact'], 'value' | 'normalizedValue'>,
): FindingValue | null {
  const raw = fact.value.trim();
  let candidate: unknown;
  switch (kind) {
    case 'text':
      candidate = { kind, value: raw };
      break;
    case 'number':
      candidate = {
        kind,
        value: fact.normalizedValue?.numeric ?? (raw === '' ? NaN : Number(raw)),
      };
      break;
    case 'boolean': {
      const word = raw.toLowerCase();
      const value = ['true', 'yes'].includes(word)
        ? true
        : ['false', 'no'].includes(word)
          ? false
          : undefined;
      candidate = { kind, value };
      break;
    }
    case 'date':
      candidate = { kind, value: raw };
      break;
    case 'list': {
      const parsed = parseJson(raw);
      candidate = { kind, value: Array.isArray(parsed) ? parsed : [raw] };
      break;
    }
    case 'range':
      candidate = { kind, value: parseJson(raw) };
      break;
    case 'location': {
      // PB-024 writes "lat,lon"; PB-026 writes {"lat","lon"} JSON.
      const pair = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(raw);
      candidate = {
        kind,
        value: pair ? { lat: Number(pair[1]), lon: Number(pair[2]) } : parseJson(raw),
      };
      break;
    }
  }
  const result = FindingValue.safeParse(candidate);
  return result.success ? result.data : null;
}

const sorted = (ids: Iterable<string>): string[] =>
  [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** Decide each requested field from the store, in request order. */
export function decideFindings(
  state: EvidenceState,
  requestedFieldIds: readonly string[],
  options: FindingRuleOptions = {},
): { decisions: RuleDecision[]; skipped: SkippedField[] } {
  const decisions: RuleDecision[] = [];
  const skipped: SkippedField[] = [];
  const excluded = options.exclude?.evidenceIds ?? new Set<string>();

  for (const fieldId of requestedFieldIds) {
    const field = getField(fieldId);
    if (field === undefined) {
      skipped.push({ fieldId, reason: 'not a catalog field' });
      continue;
    }
    const all = state.evidence.filter((item) => item.subjectId === fieldId);
    const items = all.filter((item) => !excluded.has(item.evidenceId));
    const conflicts = state.conflicts.filter((conflict) => conflict.subjectId === fieldId);
    if (items.length === 0) {
      skipped.push({
        fieldId,
        reason:
          all.length > 0 && options.exclude
            ? options.exclude.reason
            : 'no value evidence from any stage',
      });
      continue;
    }
    // A stored conflict can never be resolved by leaving some of its evidence out.
    if (conflicts.some((conflict) => conflict.evidenceIds.some((id) => excluded.has(id)))) {
      skipped.push({ fieldId, reason: 'a stored conflict cites excluded evidence' });
      continue;
    }

    const typed = items.map((item) => ({
      item,
      value: toFindingValue(field.valueKind, item.fact),
    }));
    const unreadable = typed.find((entry) => entry.value === null);
    if (unreadable) {
      skipped.push({
        fieldId,
        reason: `value "${unreadable.item.fact.value}" can't be read as ${field.valueKind}`,
      });
      continue;
    }
    let mapped = typed.map((entry) => ({ item: entry.item, value: entry.value! }));

    // Several agreeing list items (e.g. one per planning case) make one list,
    // not a conflict. Each item still cites only its own source.
    // PROVISIONAL(Q2): list item shape is unconfirmed.
    if (field.valueKind === 'list' && conflicts.length === 0 && mapped.length > 1) {
      const union = sorted(mapped.flatMap((entry) => entry.value.value as string[]));
      const value: FindingValue = { kind: 'list', value: union };
      mapped = mapped.map((entry) => ({ item: entry.item, value }));
    }

    const groups = new Map<string, { value: FindingValue; sourceIds: Set<string> }>();
    for (const { item, value } of mapped) {
      const key = canonicalJson(value);
      const group = groups.get(key) ?? { value, sourceIds: new Set<string>() };
      group.sourceIds.add(item.fact.sourceId);
      groups.set(key, group);
    }
    const evidenceIds = sorted(items.map((item) => item.evidenceId));
    const valueMappings = mapped
      .map(({ item, value }) => ({ evidenceId: item.evidenceId, value }))
      .sort((a, b) => (a.evidenceId < b.evidenceId ? -1 : 1));
    const sourceIds = sorted(items.map((item) => item.fact.sourceId));
    const base = { fieldId, sourceIds, inputFactIds: [], documentTypes: [] };

    if (groups.size === 1 && conflicts.length === 0) {
      const [only] = groups.values();
      decisions.push({
        finding: { ...base, status: 'evidenced', value: only!.value, candidates: [] },
        evidenceIds,
        packetIds: [],
        valueMappings,
        rationale: `Fixed rule: ${items.length} evidence item(s) agree on one value.`,
      });
    } else if (groups.size >= 2) {
      const candidates = [...groups.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([, group]) => ({ value: group.value, sourceIds: sorted(group.sourceIds) }));
      decisions.push({
        finding: {
          ...base,
          status: 'conflicting',
          candidates,
          note: `${candidates.length} different values; no winner chosen.`,
        },
        evidenceIds,
        packetIds: [],
        valueMappings,
        rationale: `Fixed rule: evidence disagrees${conflicts.length ? ' and a conflict is stored' : ''}; every candidate kept.`,
      });
    } else {
      skipped.push({
        fieldId,
        reason: 'a conflict is stored but the typed values agree; needs review',
      });
    }
  }
  return { decisions, skipped };
}

/** How a model's reading is typed. */
export interface ReadingOptions {
  /**
   * Accept the empty JSON list `[]` as a list reading: an explicit "none
   * found" (no overlay zone applies), which the output contract allows as
   * an `evidenced` empty list with a cited source (ADR 0001: a list is an
   * array of nonblank strings; it is not a null or placeholder). Only the
   * Workspace Lead's compile opts in, and its verification gate publishes
   * the empty list only when a reviewed fact stating the absence verified.
   * Off by default: the evaluation runner still refuses `[]`.
   */
  allowEmptyList?: boolean;
}

/**
 * Type a model's reading for a field outside the standards normalizer. A list
 * field takes only a JSON array of non-empty strings: the stages' convention
 * of wrapping one raw string as a one-item list would turn any sentence the
 * model returned into an "allowed use". Other kinds read as toFindingValue
 * reads stage values.
 */
export function readAdoptedValue(
  kind: ValueKind,
  raw: string,
  options: ReadingOptions = {},
): FindingValue | { refused: string } {
  if (kind === 'list') {
    const parsed = parseJson(raw.trim());
    if (options.allowEmptyList === true && Array.isArray(parsed) && parsed.length === 0) {
      return { kind: 'list', value: [] };
    }
    const items = Array.isArray(parsed)
      ? parsed.map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
      : [];
    if (items.length === 0 || items.some((entry) => entry === '')) {
      return { refused: 'the reading is not a JSON list of values' };
    }
    const value = FindingValue.safeParse({ kind, value: items });
    return value.success ? value.data : { refused: 'the reading is not a valid list value' };
  }
  return toFindingValue(kind, { value: raw }) ?? { refused: `not readable as ${kind}` };
}

/**
 * Type a model's reading for any catalog field, in code (PB-070). The Table
 * 2-3 standards go through normalizeDevelopmentStandard (min_lot_area and
 * max_density need the parcel's zone code); every other field reads as
 * readAdoptedValue reads it. The evaluation runner and the Lead run share
 * this one rule, so a value is typed the same way whichever drove the run.
 */
export function readFieldReading(
  fieldId: string,
  raw: string,
  zoneCode?: string,
  options: ReadingOptions = {},
): FindingValue | { refused: string } {
  if (NORMALIZED_STANDARDS_FIELDS.has(fieldId)) {
    const normalized = normalizeDevelopmentStandard(fieldId, raw, zoneCode);
    return normalized.kind === 'ok'
      ? { kind: 'number', value: normalized.normalizedValue.numeric }
      : { refused: normalized.reason };
  }
  const field = getField(fieldId);
  if (field === undefined) return { refused: 'not a catalog field' };
  return readAdoptedValue(field.valueKind, raw, options);
}

/**
 * Turns an adopted packet's value, a model's reading of quoted evidence, into
 * a typed value in code, or says why it can't.
 */
export type PacketValueReader = (
  fieldId: string,
  packet: ResearchPacket & { value: string },
) => FindingValue | { refused: string };

/**
 * Findings from adopted synthesis packets, for fields the value rules left
 * undecided. The typed value comes from `read`, never from the model alone,
 * and every evidence item the packet rests on maps to it, so export still
 * checks each citation. A field with several packets, a packet that is not
 * `evidenced`, or a stored conflict stays remaining with a reason.
 */
export function decideAdoptedPackets(
  state: EvidenceState,
  fieldIds: readonly string[],
  read: PacketValueReader,
): { decisions: RuleDecision[]; skipped: SkippedField[] } {
  const decisions: RuleDecision[] = [];
  const skipped: SkippedField[] = [];
  for (const fieldId of fieldIds) {
    const packets = state.packets.filter((packet) => packet.catalogRowId === fieldId);
    if (packets.length === 0) continue;
    const field = getField(fieldId);
    const refuse = (reason: string) => skipped.push({ fieldId, reason });
    if (field === undefined) {
      refuse('not a catalog field');
      continue;
    }
    if (packets.length > 1) {
      refuse(`${packets.length} adopted packets propose for this field; none is chosen`);
      continue;
    }
    const packet = packets[0]!;
    if (packet.resolutionStatus !== 'evidenced' || packet.value === undefined) {
      refuse(`the adopted packet is ${packet.resolutionStatus} with no value to export`);
      continue;
    }
    if (state.conflicts.some((conflict) => conflict.subjectId === fieldId)) {
      refuse('a conflict is stored for this field; an adopted reading cannot resolve it');
      continue;
    }
    const factIds = new Set(packet.proposedFacts.map((fact) => fact.factId));
    const items = state.evidence.filter(
      (item) => item.subjectId === fieldId && factIds.has(item.fact.factId),
    );
    if (items.length === 0) {
      refuse('the adopted packet rests on no stored evidence for this field');
      continue;
    }
    const value = read(fieldId, { ...packet, value: packet.value });
    if ('refused' in value) {
      refuse(`the adopted reading could not be typed: ${value.refused}`);
      continue;
    }
    if (value.kind !== field.valueKind) {
      refuse(`the adopted reading typed as ${value.kind}, but the field is ${field.valueKind}`);
      continue;
    }
    decisions.push({
      finding: {
        fieldId,
        sourceIds: sorted(items.map((item) => item.fact.sourceId)),
        inputFactIds: [],
        documentTypes: [],
        status: 'evidenced',
        value,
        candidates: [],
      },
      evidenceIds: sorted(items.map((item) => item.evidenceId)),
      packetIds: [packet.packetId],
      valueMappings: sorted(items.map((item) => item.evidenceId)).map((evidenceId) => ({
        evidenceId,
        value,
      })),
      rationale: `Adopted reading: packet ${packet.packetId} read the cited evidence, and code typed the reading as ${canonicalJson(value)}.`,
    });
  }
  return { decisions, skipped };
}
