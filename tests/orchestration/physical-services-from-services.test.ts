import { afterEach, describe, expect, it } from 'vitest';
import { evidenceRecordId } from '../../src/evidence/store.js';
import {
  NOT_FOUND_CAVEAT,
  validatePhysicalServicesResult,
} from '../../src/orchestration/physical-services.js';
import { buildPhysicalServicesAssignment } from '../../src/orchestration/physical-services-from-services.js';
import type { ServicesResolver } from '../../src/orchestration/site-services.js';
import {
  RETRIEVED_ON,
  assignmentOptions,
  cleanupServicesWorkspaces,
  prepareServicesWorkspace,
  runServices,
  syntheticResult,
} from '../helpers/physical-services-fixtures.js';
// @ts-expect-error plain ESM
import { fixtureServicesResolver } from '../../scripts/fixture-services.mjs';

afterEach(cleanupServicesWorkspaces);

const WATER = 'services.water_provider';

/** The fixture resolver with one finding rewritten, to reach the paths the fixture does not. */
function patchedResolver(
  mode: string,
  patch: (findings: { fieldId: string; [key: string]: unknown }[]) => void,
): ServicesResolver {
  const base = fixtureServicesResolver({ mode }) as ServicesResolver;
  return {
    name: base.name,
    version: base.version,
    async resolve(query) {
      const raw = (await base.resolve(query)) as { findings?: { fieldId: string }[] };
      if (raw.findings) patch(raw.findings);
      return raw;
    },
  };
}

describe('PB-034 assignment from a supported PB-027 outcome', () => {
  it("turns PB-027's evidence for the field into value candidates with the stage's IDs", async () => {
    const w = await prepareServicesWorkspace('bridge-supported');
    const outcome = await runServices(w);
    const built = buildPhysicalServicesAssignment(
      w.ws,
      w.taskId,
      outcome,
      assignmentOptions(w, WATER),
    );
    if (built.kind !== 'assignment') throw new Error(built.reason);
    const { assignment } = built;
    expect(assignment.lookup).toMatchObject({
      stage: 'PB-027',
      artifactPath: outcome.relativePath,
      outcome: 'supported',
      reason: 'supported by 1 source',
      requestedDocuments: [],
      holdingSources: [],
    });
    expect(assignment.evidence).toHaveLength(1);
    const [item] = assignment.evidence;
    const stored = outcome.proposals.evidence.find((e) => e.subjectId === WATER)!;
    expect(item!.evidenceId).toBe(stored.evidenceId);
    expect(item!.fact).toEqual(stored.fact);
    expect(item!.fact.value).toBe('Example Water District');
    expect(item!.fact.derivation).toBe('source-extracted-value');
    expect(outcome.proposals.sources).toContainEqual(item!.source);
    expect(assignment.lookup.searched).toEqual([
      {
        name: item!.source.citation,
        authority: 'agency-database',
        query: `${WATER}: supported by 1 source`,
        found: true,
      },
    ]);
    expect(assignment.task).toMatchObject({
      catalogRowId: WATER,
      assignedRole: 'physical-services-researcher',
      jurisdictions: ['City of Example', 'Example County', 'CA'],
    });
    expect(assignment.task.taskId).not.toBe(w.taskId);
    expect(built.requestBytes).toBeGreaterThan(0);
    const result = syntheticResult(assignment);
    expect(validatePhysicalServicesResult(assignment, result).packet).toMatchObject({
      resolutionStatus: 'evidenced',
      value: 'Example Water District',
    });
  });

  it('keeps a list-kind field in its stored JSON form', async () => {
    const w = await prepareServicesWorkspace('bridge-list');
    const built = buildPhysicalServicesAssignment(
      w.ws,
      w.taskId,
      await runServices(w),
      assignmentOptions(w, 'services.telecom'),
    );
    if (built.kind !== 'assignment') throw new Error(built.reason);
    expect(built.assignment.evidence[0]!.fact.value).toBe(
      '["Fiber, up to 1 Gbps","Cable, up to 500 Mbps"]',
    );
    expect(syntheticResult(built.assignment).packet.value).toBe(
      '["Fiber, up to 1 Gbps","Cable, up to 500 Mbps"]',
    );
  });

  it("keeps both sides of a PB-027 conflict, carries the stage's conflict record, and never picks a winner", async () => {
    const w = await prepareServicesWorkspace('bridge-conflict');
    const outcome = await runServices(w, { mode: 'conflict' });
    const built = buildPhysicalServicesAssignment(
      w.ws,
      w.taskId,
      outcome,
      assignmentOptions(w, WATER),
    );
    if (built.kind !== 'assignment') throw new Error(built.reason);
    const { assignment } = built;
    expect(assignment.evidence.map((item) => item.fact.value)).toEqual([
      'Example Water District',
      'Example Regional Water Agency',
    ]);
    expect(assignment.lookup.searched).toHaveLength(2);
    expect(assignment.lookupLimitations).toEqual([
      expect.stringContaining('PB-027 recorded a conflict for services.water_provider'),
    ]);
    const conflicting = syntheticResult(assignment);
    const packet = validatePhysicalServicesResult(assignment, conflicting).packet;
    expect(packet.resolutionStatus).toBe('conflicting');
    expect(packet.value).toBeUndefined();
    expect([...conflicting.packet.conflicts[0]!.evidenceIds].sort()).toEqual(
      [...outcome.proposals.conflicts[0]!.evidenceIds].sort(),
    );
    const winner = syntheticResult(assignment, {
      resolutionStatus: 'evidenced',
      value: 'Example Water District',
      conflicts: [],
    });
    expect(() => validatePhysicalServicesResult(assignment, winner)).toThrow('no winner');
  });
});

describe('PB-034 assignment from PB-027 outcomes without evidence', () => {
  it('names the documents for a capacity field a map tried to answer, and for a resolver request', async () => {
    const w = await prepareServicesWorkspace('bridge-capacity');
    const outcome = await runServices(w);
    const water = buildPhysicalServicesAssignment(
      w.ws,
      w.taskId,
      outcome,
      assignmentOptions(w, 'services.water_capacity'),
    );
    if (water.kind !== 'assignment') throw new Error(water.reason);
    expect(water.assignment.evidence).toEqual([]);
    expect(water.assignment.lookup).toMatchObject({
      outcome: 'requires-document',
      reason:
        'a service-area-map shows availability only; capacity needs a will-serve letter or capacity study',
      requestedDocuments: ['will-serve letter or capacity study from the provider'],
      searched: [],
    });
    const result = syntheticResult(water.assignment);
    const packet = validatePhysicalServicesResult(water.assignment, result).packet;
    expect(packet).toMatchObject({ resolutionStatus: 'requires-document', proposedFacts: [] });
    expect(packet.value).toBeUndefined();
    // The map's "Adequate capacity" sits in PB-027's raw findings and never reaches the packet.
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    expect(
      outcome.result.findings.find((f) => f.fieldId === 'services.water_capacity')!.value,
    ).toBe('Adequate capacity');
    expect(JSON.stringify(result)).not.toContain('Adequate capacity');

    const electric = buildPhysicalServicesAssignment(
      w.ws,
      w.taskId,
      outcome,
      assignmentOptions(w, 'services.electric_capacity'),
    );
    if (electric.kind !== 'assignment') throw new Error(electric.reason);
    expect(electric.assignment.lookup.requestedDocuments).toEqual(['utility load letter']);

    const access = buildPhysicalServicesAssignment(
      w.ws,
      w.taskId,
      outcome,
      assignmentOptions(w, 'physical.site_access'),
    );
    if (access.kind !== 'assignment') throw new Error(access.reason);
    expect(access.assignment.lookup).toMatchObject({
      outcome: 'requires-document',
      requestedDocuments: ['site survey or site photographs'],
    });
  });

  it('cites the PB-027 lookup record for a not-found field and carries the caveat', async () => {
    const w = await prepareServicesWorkspace('bridge-not-found');
    const outcome = await runServices(w);
    const built = buildPhysicalServicesAssignment(
      w.ws,
      w.taskId,
      outcome,
      assignmentOptions(w, 'services.gas'),
    );
    if (built.kind !== 'assignment') throw new Error(built.reason);
    expect(built.assignment.evidence).toEqual([]);
    expect(built.assignment.lookup).toMatchObject({
      outcome: 'not-found',
      reason: 'no gas main mapped within 500 ft',
      holdingSources: [],
    });
    expect(built.assignment.lookup.searched).toEqual([
      {
        name: `PB-027 site-services lookup via fixture-services v1 (${outcome.relativePath})`,
        authority: 'agency-database',
        query: 'services.gas: no gas main mapped within 500 ft',
        found: false,
      },
    ]);
    expect(built.assignment.lookupLimitations).toContain(NOT_FOUND_CAVEAT);
    const result = syntheticResult(built.assignment);
    expect(validatePhysicalServicesResult(built.assignment, result).packet).toMatchObject({
      resolutionStatus: 'not-found',
      authoritiesSearched: built.assignment.lookup.searched,
    });
    expect(() =>
      validatePhysicalServicesResult(
        built.assignment,
        syntheticResult(built.assignment, { resolutionStatus: 'not-applicable' }),
      ),
    ).toThrow('stays not-found');
  });

  it('also cites the source the resolver named in a not-found answer', async () => {
    const w = await prepareServicesWorkspace('bridge-not-found-source');
    const outcome = await runServices(w, {
      resolver: patchedResolver('found', (findings) => {
        const gas = findings.find((f) => f.fieldId === 'services.gas')!;
        gas.sourceIndex = 6; // the city's right-of-way records
      }),
    });
    const built = buildPhysicalServicesAssignment(
      w.ws,
      w.taskId,
      outcome,
      assignmentOptions(w, 'services.gas'),
    );
    if (built.kind !== 'assignment') throw new Error(built.reason);
    expect(built.assignment.lookup.searched.map((s) => [s.name, s.found])).toEqual([
      [`PB-027 site-services lookup via fixture-services v1 (${outcome.relativePath})`, false],
      ['Synthetic City services and right-of-way records (fictional), fixture "city"', false],
    ]);
  });

  it('cites the lookup record as the holding source when the resolver named none', async () => {
    const w = await prepareServicesWorkspace('bridge-unavailable');
    const outcome = await runServices(w);
    const built = buildPhysicalServicesAssignment(
      w.ws,
      w.taskId,
      outcome,
      assignmentOptions(w, 'physical.geotechnical'),
    );
    if (built.kind !== 'assignment') throw new Error(built.reason);
    const { lookup } = built.assignment;
    expect(lookup.outcome).toBe('unavailable');
    expect(lookup.holdingSources).toHaveLength(1);
    expect(lookup.holdingSources[0]).toMatchObject({
      citation: `PB-027 site-services lookup via fixture-services v1 (${outcome.relativePath}): fixture state geology portal offline`,
      publisher: 'fixture-services',
      authority: 'agency-database',
      retrievedOn: RETRIEVED_ON,
    });
    expect(lookup.searched).toEqual([
      {
        name: lookup.holdingSources[0]!.citation,
        authority: 'agency-database',
        query: 'physical.geotechnical: fixture state geology portal offline',
        found: false,
      },
    ]);
    const result = syntheticResult(built.assignment);
    expect(validatePhysicalServicesResult(built.assignment, result).packet).toMatchObject({
      resolutionStatus: 'unavailable',
      sources: lookup.holdingSources,
    });
  });

  it("cites the named source with PB-027's own ID when the resolver could not read it", async () => {
    const w = await prepareServicesWorkspace('bridge-unavailable-source');
    const outcome = await runServices(w, {
      resolver: patchedResolver('found', (findings) => {
        const geo = findings.find((f) => f.fieldId === 'physical.geotechnical')!;
        geo.sourceIndex = 8; // the regional air district dataset, used elsewhere by PB-027
      }),
    });
    const built = buildPhysicalServicesAssignment(
      w.ws,
      w.taskId,
      outcome,
      assignmentOptions(w, 'physical.geotechnical'),
    );
    if (built.kind !== 'assignment') throw new Error(built.reason);
    const [holding] = built.assignment.lookup.holdingSources;
    // PB-027 stored this source for physical.air_quality; the holding source IS that record.
    expect(outcome.proposals.sources).toContainEqual(holding);
    if (outcome.result.kind !== 'found') throw new Error('expected found');
    const spec = outcome.result.sources[8]!;
    expect(holding!.sourceId).toBe(
      evidenceRecordId('source', w.taskId, {
        resolver: 'fixture-services',
        index: 8,
        citation: spec.citation,
        kind: spec.kind,
        retrievedOn: RETRIEVED_ON,
      }),
    );
  });

  it('gives every field a holding source when the whole lookup is unavailable', async () => {
    const w = await prepareServicesWorkspace('bridge-whole-unavailable', {
      requestedFieldIds: [WATER, 'services.gas'],
    });
    for (const mode of ['unavailable', 'throws']) {
      const outcome = await runServices(w, { mode });
      expect(outcome.result.kind).toBe('unavailable');
      for (const fieldId of [WATER, 'services.gas']) {
        const built = buildPhysicalServicesAssignment(
          w.ws,
          w.taskId,
          outcome,
          assignmentOptions(w, fieldId),
        );
        if (built.kind !== 'assignment') throw new Error(built.reason);
        expect(built.assignment.lookup.outcome).toBe('unavailable');
        expect(built.assignment.lookup.holdingSources[0]!.citation).toContain(
          mode === 'throws' ? 'timed out' : 'portal offline',
        );
        validatePhysicalServicesResult(built.assignment, syntheticResult(built.assignment));
      }
    }
  });

  it('cites the search for every field when the whole lookup found nothing', async () => {
    const w = await prepareServicesWorkspace('bridge-whole-not-found', {
      requestedFieldIds: [WATER],
    });
    const outcome = await runServices(w, { mode: 'not-found' });
    const built = buildPhysicalServicesAssignment(
      w.ws,
      w.taskId,
      outcome,
      assignmentOptions(w, WATER),
    );
    if (built.kind !== 'assignment') throw new Error(built.reason);
    expect(built.assignment.lookup).toMatchObject({
      outcome: 'not-found',
      reason: 'no service records for the fixture parcel',
    });
    expect(built.assignment.lookup.searched).toHaveLength(1);
  });
});

describe('PB-034 refusals and caller errors', () => {
  it("refuses PB-027's unknown outcomes: no source, a point-only match, an unfit value, an ambiguous parcel", async () => {
    const w = await prepareServicesWorkspace('bridge-unknown');
    const found = await runServices(w);
    const drainage = buildPhysicalServicesAssignment(
      w.ws,
      w.taskId,
      found,
      assignmentOptions(w, 'physical.drainage'),
    );
    expect(drainage).toEqual({
      kind: 'refused',
      fieldId: 'physical.drainage',
      reason: 'PB-027 reports physical.drainage unknown: no source answered this field',
    });
    const point = await runServices(w, { mode: 'point-only' });
    expect(
      buildPhysicalServicesAssignment(
        w.ws,
        w.taskId,
        point,
        assignmentOptions(w, 'services.water_service'),
      ),
    ).toMatchObject({ kind: 'refused', reason: expect.stringContaining('unconfirmed parcel') });
    const invalid = await runServices(w, { mode: 'invalid-value' });
    expect(
      buildPhysicalServicesAssignment(
        w.ws,
        w.taskId,
        invalid,
        assignmentOptions(w, 'services.telecom'),
      ),
    ).toMatchObject({ kind: 'refused', reason: expect.stringContaining('unknown') });
    const ambiguous = await runServices(w, { mode: 'ambiguous' });
    expect(
      buildPhysicalServicesAssignment(w.ws, w.taskId, ambiguous, assignmentOptions(w, WATER)),
    ).toMatchObject({ kind: 'refused', reason: expect.stringContaining('2 parcels match') });
  });

  it('refuses a field the task did not request, and rejects a wrong field or task', async () => {
    const w = await prepareServicesWorkspace('bridge-scope', { requestedFieldIds: [WATER] });
    const outcome = await runServices(w);
    expect(
      buildPhysicalServicesAssignment(
        w.ws,
        w.taskId,
        outcome,
        assignmentOptions(w, 'services.gas'),
      ),
    ).toMatchObject({ kind: 'refused', reason: expect.stringContaining('did not request') });
    expect(() =>
      buildPhysicalServicesAssignment(
        w.ws,
        w.taskId,
        outcome,
        assignmentOptions(w, 'physical.flood_zone'),
      ),
    ).toThrow('not a PB-027');
    expect(() =>
      buildPhysicalServicesAssignment(
        w.ws,
        w.taskId,
        outcome,
        assignmentOptions(w, WATER, {
          task: { ...assignmentOptions(w, WATER).task, taskId: 'another-task' },
        }),
      ),
    ).toThrow('belong to task');
    expect(() =>
      buildPhysicalServicesAssignment(
        w.ws,
        w.taskId,
        outcome,
        assignmentOptions(w, WATER, {
          task: { ...assignmentOptions(w, WATER).task, jurisdictions: [] },
        }),
      ),
    ).toThrow();
  });

  it('refuses, rather than truncates, an assignment whose request would exceed the byte cap', async () => {
    const w = await prepareServicesWorkspace('bridge-cap');
    const outcome = await runServices(w);
    expect(
      buildPhysicalServicesAssignment(
        w.ws,
        w.taskId,
        outcome,
        assignmentOptions(w, WATER, { maxRequestBytes: 1024 }),
      ),
    ).toMatchObject({ kind: 'refused', reason: expect.stringContaining('1024-byte cap') });
  });
});
