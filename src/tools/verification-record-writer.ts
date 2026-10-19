/**
 * write_verification_record: the Verification role's only write capability.
 *
 * Validates the assessment (shape plus verdict/check invariants) and pins
 * the destination under the workspace's verification/ area — the designated
 * non-canonical review location. The record carries verdicts, not adopted
 * facts, so nothing written here can become canonical evidence or output;
 * the Workspace Lead consumes assessments and deterministic compilation owns
 * anything downstream. Single safe filename segments only; existing files
 * are never overwritten.
 */
import { z } from 'zod';
import type { TypedTool } from '../harness/types.js';
import { parseVerificationAssessment } from '../schemas/verification.js';
import { SafeFileName, writeAreaJsonNoOverwrite } from './workspace-files.js';

/** The literal destination area, relative to the workspace root. */
const VERIFICATION_AREA = ['verification'] as const;

const Input = z.strictObject({
  /** One safe filename segment; the writer pins everything around it. */
  fileName: SafeFileName,
  /** The VerificationAssessment, validated before anything is written. */
  assessment: z.unknown(),
});

const Output = z.strictObject({
  /** Workspace-relative path of the written assessment. */
  path: z.string().min(1),
  assessmentId: z.string().min(1),
});

/** Build the tool bound to one workspace root. Register per run. */
export function makeVerificationRecordWriter(workspaceRoot: string): TypedTool {
  return {
    name: 'write_verification_record',
    description:
      'Write one schema-validated, non-canonical VerificationAssessment into the task ' +
      'workspace under verification/. fileName must be a single safe filename segment; ' +
      'existing files are never overwritten. Returns { path, assessmentId }.',
    mutability: 'task-scoped-write',
    inputSchema: Input,
    outputSchema: Output,
    async execute(raw) {
      const input = Input.parse(raw);
      const assessment = parseVerificationAssessment(input.assessment);
      const written = writeAreaJsonNoOverwrite(
        workspaceRoot,
        VERIFICATION_AREA,
        input.fileName,
        assessment,
      );
      return Output.parse({ path: written.path, assessmentId: assessment.assessmentId });
    },
  };
}
