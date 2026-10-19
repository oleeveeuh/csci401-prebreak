/**
 * Tests for the typed, area-constrained writers: traversal rejection,
 * overwrite rejection, destinations outside the assigned area, and
 * schema validation before anything touches disk.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolWriteError, SafeFileName } from '../../src/tools/workspace-files.js';
import { makeInspectWorkspaceTool } from '../../src/tools/inspect-workspace.js';
import { makeResearchPacketWriter } from '../../src/tools/research-packet-writer.js';
import { makeScoutFindingsWriter } from '../../src/tools/scout-findings-writer.js';
import { makeVerificationRecordWriter } from '../../src/tools/verification-record-writer.js';
import { initializeWorkspace } from '../../src/orchestration/workspace-initializer.js';
import { parseResearchPacket, type ResearchPacket } from '../../src/schemas/research-packet.js';
import { parseScoutFindings } from '../../src/schemas/scout-findings.js';
import { parseVerificationAssessment } from '../../src/schemas/verification.js';
import type { ProjectInput } from '../../src/schemas/index.js';

const projectInput: ProjectInput = {
  projectId: 'tools-test-project',
  county: 'San Bernardino',
  parcelNumber: '0000-000-00-0000',
  targetUnits: 10,
  projectType: 'multifamily',
  description: 'Synthetic test brief for typed-writer tests.',
};

/** Initialize a real workspace; tools bind to the workspace directory itself. */
function makeWorkspace(): { root: string; workspacePath: string } {
  const root = mkdtempSync(join(tmpdir(), 'prebreak-tools-test-'));
  const result = initializeWorkspace(projectInput, root);
  return { root, workspacePath: result.workspacePath };
}

function cleanup(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

/** A rejected file name fails at the schema layer or the writer layer — both are refusals. */
async function expectNameRejected(execute: Promise<unknown>): Promise<void> {
  await expect(execute).rejects.toThrow(/single safe filename segment|invalid file name/);
}

/** A minimal valid Research Packet the writers can persist. */
function validPacket(overrides: Partial<ResearchPacket> = {}): ResearchPacket {
  return {
    packetVersion: 1,
    packetId: 'packet-tools-1',
    task: {
      taskId: 'task-tools-1',
      question: 'What is the minimum lot size?',
      jurisdictions: ['US-CA'],
      assignedRole: 'analyst',
      createdAt: '2026-10-16T00:00:00.000Z',
    },
    resolutionStatus: 'not-researched',
    proposedFacts: [],
    sources: [],
    supportingPassages: [],
    conflicts: [],
    authoritiesSearched: [],
    openQuestions: [],
    limitations: { toolLimitations: [], inputLimitations: [] },
    usage: { toolCalls: 0, elapsedMs: 1 },
    producedAt: '2026-10-16T00:00:00.000Z',
    ...overrides,
  };
}

const validFindings = {
  recordVersion: 1,
  findingsId: 'findings-tools-1',
  taskId: 'task-tools-1',
  question: 'Which municipal code governs setbacks?',
  scoutedBy: 'zoning-scout',
  sourceCandidates: [
    {
      candidateId: 'cand-1',
      citation: 'City of Testville Municipal Code Title 18',
      publisher: 'City of Testville',
      relevance: 'Contains the setback tables the task asks about.',
    },
  ],
  openQuestions: [],
  createdAt: '2026-10-16T00:00:00.000Z',
};

const validAssessment = {
  recordVersion: 1,
  assessmentId: 'assess-tools-1',
  taskId: 'task-tools-1',
  subjectPacketId: 'packet-tools-1',
  verdict: 'verified',
  checks: [
    {
      checkId: 'check-1',
      method: 'source-consistency',
      passed: true,
      note: 'Cited source supports the proposed value.',
    },
  ],
  assessedBy: 'verification',
  createdAt: '2026-10-16T00:00:00.000Z',
};

describe('SafeFileName', () => {
  it.each(['packet-1.json', 'Packet_2026-10-16.json', 'a.b.c.json'])('accepts %s', (name) => {
    expect(SafeFileName.safeParse(name).success).toBe(true);
  });

  it.each([
    '../evidence/x.json',
    '..',
    '.',
    'a/b.json',
    'a\\b.json',
    'C:/temp.json',
    'trailing..',
    'na\nme.json',
    '',
  ])('rejects %s', (name) => {
    expect(SafeFileName.safeParse(name).success).toBe(false);
  });

  it('normalizes surrounding whitespace by trimming (the written name is the trimmed form)', () => {
    const parsed = SafeFileName.parse('  packet-1.json  ');
    expect(parsed).toBe('packet-1.json');
  });
});

describe('write_research_packet', () => {
  it('writes a validated packet under research/packets/ and returns its path', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeResearchPacketWriter(workspacePath);
      const result = (await tool.execute!({
        fileName: 'packet-1.json',
        packet: validPacket(),
      })) as { path: string; packetId: string };
      expect(result).toEqual({
        path: 'research/packets/packet-1.json',
        packetId: 'packet-tools-1',
      });
      const parsed = parseResearchPacket(
        JSON.parse(
          readFileSync(join(workspacePath, 'research', 'packets', 'packet-1.json'), 'utf8'),
        ),
      );
      expect(parsed.packetId).toBe('packet-tools-1');
    } finally {
      cleanup(root);
    }
  });

  it('rejects traversal destinations without writing anything', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeResearchPacketWriter(workspacePath);
      await expectNameRejected(
        tool.execute!({ fileName: '../evidence/packet-1.json', packet: validPacket() }),
      );
      await expectNameRejected(
        tool.execute!({ fileName: '../../outside.json', packet: validPacket() }),
      );
      expect(existsSync(join(workspacePath, 'evidence', 'packet-1.json'))).toBe(false);
    } finally {
      cleanup(root);
    }
  });

  it('refuses to overwrite an existing packet', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeResearchPacketWriter(workspacePath);
      await tool.execute!({ fileName: 'packet-1.json', packet: validPacket() });
      await expect(
        tool.execute!({
          fileName: 'packet-1.json',
          packet: validPacket({ packetId: 'packet-tools-2' }),
        }),
      ).rejects.toMatchObject({ reason: 'exists' });
      // The original file is intact.
      const kept = parseResearchPacket(
        JSON.parse(
          readFileSync(join(workspacePath, 'research', 'packets', 'packet-1.json'), 'utf8'),
        ),
      );
      expect(kept.packetId).toBe('packet-tools-1');
    } finally {
      cleanup(root);
    }
  });

  it('rejects a schema-invalid packet before writing anything', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeResearchPacketWriter(workspacePath);
      // 'evidenced' without sources fails packet invariants.
      const invalid = validPacket({
        resolutionStatus: 'evidenced',
        proposedFacts: [],
        sources: [],
      });
      await expect(tool.execute!({ fileName: 'bad.json', packet: invalid })).rejects.toThrow();
      expect(existsSync(join(workspacePath, 'research', 'packets'))).toBe(false);
    } finally {
      cleanup(root);
    }
  });
});

describe('write_scout_findings', () => {
  it('writes validated findings under research/scouts/', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeScoutFindingsWriter(workspacePath);
      const result = (await tool.execute!({
        fileName: 'findings-1.json',
        findings: validFindings,
      })) as { path: string; findingsId: string };
      expect(result).toEqual({
        path: 'research/scouts/findings-1.json',
        findingsId: 'findings-tools-1',
      });
      const parsed = parseScoutFindings(
        JSON.parse(
          readFileSync(join(workspacePath, 'research', 'scouts', 'findings-1.json'), 'utf8'),
        ),
      );
      expect(parsed.sourceCandidates).toHaveLength(1);
    } finally {
      cleanup(root);
    }
  });

  it('cannot write outside research/scouts/', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeScoutFindingsWriter(workspacePath);
      await expectNameRejected(
        tool.execute!({ fileName: '../packets/findings-1.json', findings: validFindings }),
      );
      await expectNameRejected(
        tool.execute!({ fileName: '../../plan/notes.json', findings: validFindings }),
      );
      // The plan scaffold is untouched.
      expect(
        JSON.parse(readFileSync(join(workspacePath, 'plan', 'research-plan.json'), 'utf8')),
      ).toEqual(expect.objectContaining({ tasks: [] }));
    } finally {
      cleanup(root);
    }
  });

  it('refuses to overwrite', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeScoutFindingsWriter(workspacePath);
      await tool.execute!({ fileName: 'findings-1.json', findings: validFindings });
      await expect(
        tool.execute!({ fileName: 'findings-1.json', findings: validFindings }),
      ).rejects.toMatchObject({ reason: 'exists' });
    } finally {
      cleanup(root);
    }
  });
});

describe('write_verification_record', () => {
  it('writes a validated, non-canonical assessment under verification/', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeVerificationRecordWriter(workspacePath);
      const result = (await tool.execute!({
        fileName: 'assess-1.json',
        assessment: validAssessment,
      })) as { path: string; assessmentId: string };
      expect(result).toEqual({
        path: 'verification/assess-1.json',
        assessmentId: 'assess-tools-1',
      });
      const parsed = parseVerificationAssessment(
        JSON.parse(readFileSync(join(workspacePath, 'verification', 'assess-1.json'), 'utf8')),
      );
      expect(parsed.verdict).toBe('verified');
    } finally {
      cleanup(root);
    }
  });

  it('cannot write into evidence/, output/, or any other area', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeVerificationRecordWriter(workspacePath);
      await expectNameRejected(
        tool.execute!({ fileName: '../evidence/items.jsonl', assessment: validAssessment }),
      );
      await expectNameRejected(
        tool.execute!({ fileName: '../output/final.json', assessment: validAssessment }),
      );
      // The canonical scaffolds are untouched.
      expect(readFileSync(join(workspacePath, 'output', 'final.json'), 'utf8')).toMatch(/pending/);
    } finally {
      cleanup(root);
    }
  });

  it('enforces the verdict/check invariants before writing', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeVerificationRecordWriter(workspacePath);
      const failedCheck = { ...validAssessment.checks[0]!, passed: false };
      await expect(
        tool.execute!({
          fileName: 'bad-assess.json',
          assessment: { ...validAssessment, verdict: 'verified', checks: [failedCheck] },
        }),
      ).rejects.toThrow(/failed/);
      expect(existsSync(join(workspacePath, 'verification', 'bad-assess.json'))).toBe(false);
    } finally {
      cleanup(root);
    }
  });

  it('refuses to overwrite', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeVerificationRecordWriter(workspacePath);
      await tool.execute!({ fileName: 'assess-1.json', assessment: validAssessment });
      await expect(
        tool.execute!({ fileName: 'assess-1.json', assessment: validAssessment }),
      ).rejects.toMatchObject({ reason: 'exists' });
    } finally {
      cleanup(root);
    }
  });
});

describe('inspect_workspace', () => {
  it('reports a valid initialized workspace', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeInspectWorkspaceTool(workspacePath);
      const result = (await tool.execute!({})) as { valid: boolean; missing: string[] };
      expect(result.valid).toBe(true);
      expect(result.missing).toEqual([]);
    } finally {
      cleanup(root);
    }
  });

  it('reports a workspace with a missing required file as invalid', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      rmSync(join(workspacePath, 'output', 'final.json'));
      const tool = makeInspectWorkspaceTool(workspacePath);
      const result = (await tool.execute!({})) as { valid: boolean; missing: string[] };
      expect(result.valid).toBe(false);
      expect(result.missing).toContain('output/final.json');
    } finally {
      cleanup(root);
    }
  });

  it('is read-only over an uninitialized directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prebreak-inspect-empty-'));
    try {
      const tool = makeInspectWorkspaceTool(root);
      const result = (await tool.execute!({})) as { valid: boolean };
      expect(result.valid).toBe(false);
      // Nothing was created by inspecting.
      expect(existsSync(join(root, 'inputs'))).toBe(false);
    } finally {
      cleanup(root);
    }
  });
});

describe('writeAreaJsonNoOverwrite discipline', () => {
  it('never overwrites through a symlinked file name', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      // A symlink planted where the writer would put its file: 'wx' must
      // refuse it instead of writing through to the plan scaffold.
      const { mkdirSync, symlinkSync } = await import('node:fs');
      const planPath = join(workspacePath, 'plan', 'research-plan.json');
      const before = readFileSync(planPath, 'utf8');
      mkdirSync(join(workspacePath, 'research', 'packets'), { recursive: true });
      symlinkSync(planPath, join(workspacePath, 'research', 'packets', 'link.json'), 'file');
      const tool = makeResearchPacketWriter(workspacePath);
      await expect(
        tool.execute!({ fileName: 'link.json', packet: validPacket() }),
      ).rejects.toMatchObject({ reason: 'exists' });
      expect(readFileSync(planPath, 'utf8')).toBe(before);
    } finally {
      cleanup(root);
    }
  });

  it('guards crafted traversal names against escaping the area', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      writeFileSync(join(workspacePath, 'guard.json'), 'sentinel');
      const tool = makeResearchPacketWriter(workspacePath);
      await expectNameRejected(
        tool.execute!({ fileName: '....//guard.json', packet: validPacket() }),
      );
      await expectNameRejected(tool.execute!({ fileName: 'guard.json/x', packet: validPacket() }));
      // The sentinel is untouched, and nothing escaped the area.
      expect(readFileSync(join(workspacePath, 'guard.json'), 'utf8')).toBe('sentinel');
    } finally {
      cleanup(root);
    }
  });

  it('reports a refusal through ToolWriteError with a structured reason', async () => {
    const { root, workspacePath } = makeWorkspace();
    try {
      const tool = makeResearchPacketWriter(workspacePath);
      const outcome = await tool.execute!({ fileName: 'ok.json', packet: validPacket() })
        .then(() => 'written')
        .catch((cause: unknown) =>
          cause instanceof ToolWriteError ? `refused:${cause.reason}` : 'other',
        );
      expect(outcome).toBe('written');
      const outcome2 = await tool.execute!({ fileName: 'ok.json', packet: validPacket() })
        .then(() => 'written')
        .catch((cause: unknown) =>
          cause instanceof ToolWriteError ? `refused:${cause.reason}` : 'other',
        );
      expect(outcome2).toBe('refused:exists');
    } finally {
      cleanup(root);
    }
  });
});
