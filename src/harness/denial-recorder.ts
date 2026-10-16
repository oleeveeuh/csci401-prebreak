/**
 * Permission-denial recorders.
 *
 * Every denied tool call is recorded — who, what, why, never credentials,
 * document contents, prompts, unrestricted arguments, or environment
 * values. The runtime always keeps an in-memory log; a recorder from here
 * can mirror the log into durable storage (audit/denials.jsonl). A recorder
 * that throws is a fail-closed signal: the adapters surface it as a
 * PermissionDeniedError with reason 'recorder-unavailable', and the denied
 * call still never executes.
 */
import { appendFileSync } from 'node:fs';
import { z } from 'zod';
import { IsoDate } from '../schemas/project-input.js';
import { DENIAL_REASONS, TOOL_MUTABILITY_CLASSES } from './types.js';
import type { DenialRecorder, ToolDenialRecord } from './types.js';

/** Schema for one denial record; recorders validate before persisting. */
export const ToolDenialRecordSchema = z.strictObject({
  recordedAt: IsoDate,
  taskId: z.string().min(1).nullable(),
  sessionId: z.string().min(1).nullable(),
  role: z.string().trim().min(1).max(64),
  tool: z.string().trim().min(1).max(64),
  category: z.enum([...TOOL_MUTABILITY_CLASSES, 'unknown']),
  reason: z.enum(DENIAL_REASONS),
  outcome: z.literal('denied'),
});

/** Keeps every record in memory. The default recorder behind HarnessRuntime.denials. */
export class InMemoryDenialRecorder implements DenialRecorder {
  private readonly records: ToolDenialRecord[] = [];

  record(denial: ToolDenialRecord): void {
    this.records.push(denial);
  }

  /** Everything recorded so far, in order. */
  get all(): readonly ToolDenialRecord[] {
    return this.records;
  }
}

/**
 * Appends one JSON line per denial to a file (conventionally
 * audit/denials.jsonl inside the workspace's audit area, which model roles
 * never write). Validates each record before touching the filesystem and
 * rethrows I/O errors so the caller can fail closed.
 */
export class JsonlFileDenialRecorder implements DenialRecorder {
  constructor(private readonly filePath: string) {}

  record(denial: ToolDenialRecord): void {
    const validated = ToolDenialRecordSchema.parse(denial);
    appendFileSync(this.filePath, `${JSON.stringify(validated)}\n`, { flag: 'a' });
  }
}
