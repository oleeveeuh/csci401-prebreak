/**
 * PB-076: the recorder behind the research tools' refusal sink.
 *
 * The guarded fetch hands back a refusal as data; until PB-076 nothing
 * persisted it. This recorder is built once per run (the Lead command wires
 * it beside the capture sink), and:
 *
 * - the tools call `record` for every refusal, which stamps the launch in
 *   flight and writes the record through to
 *   `research/refused-fetches.json` (atomic write-then-rename) before the
 *   tool reply goes back to the model — so a refusal is never lost, even
 *   if the launch or the process stops right after;
 * - the dispatcher calls `beginLaunch` before each launch and `endLaunch`
 *   after it, so every recorded refusal carries the field, attempt, role,
 *   and execution id it belonged to;
 * - the Lead step and the driver read `forLaunch` / the file to decide
 *   which fields wait on a hand-supplied document.
 *
 * A failing write fails the tool call, like a failing capture sink
 * (PB-064): the refusal is the run's evidence, and dropping it silently
 * would reintroduce exactly the gap PB-076 closes.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import {
  REFUSED_FETCHES_PATH,
  RefusedFetchRecord1,
  type RefusedFetchRecord,
} from '../schemas/refused-fetch.js';

/** The launch context a refusal is stamped with. */
export interface LaunchContext {
  fieldId: string;
  attempt: number;
  role: string;
  executionId: string;
}

/** What a tool hands the recorder: the guarded refusal's own facts. */
export interface RefusalInput {
  tool: 'web-fetch' | 'web-search';
  url: string;
  reason: RefusedFetchRecord['reason'];
  status?: number;
  detail: string;
}

export class FetchRefusalRecorder {
  private context: LaunchContext | undefined;

  constructor(
    private readonly workspacePath: string,
    private readonly taskId: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Mark the launch refusals belong to until `endLaunch`. */
  beginLaunch(context: LaunchContext): void {
    this.context = context;
  }

  endLaunch(): void {
    this.context = undefined;
  }

  /** Refusals recorded for one field's launch attempt, in order. */
  forLaunch(fieldId: string, attempt: number): RefusedFetchRecord[] {
    return this.readAll().filter((entry) => entry.fieldId === fieldId && entry.attempt === attempt);
  }

  /** Every refusal recorded for this task, newest last. */
  readAll(): RefusedFetchRecord[] {
    return readRefusedFetches(this.workspacePath, this.taskId).entries;
  }

  /** Record one refusal: stamp the launch in flight and persist first. */
  record(refusal: RefusalInput): void {
    const context = this.context;
    const entry: RefusedFetchRecord = {
      tool: refusal.tool,
      url: refusal.url.slice(0, 2048),
      reason: refusal.reason,
      detail: refusal.detail.slice(0, 512),
      at: this.now().toISOString(),
      ...(refusal.status !== undefined ? { status: refusal.status } : {}),
      ...(context !== undefined
        ? {
            fieldId: context.fieldId,
            attempt: context.attempt,
            role: context.role,
            executionId: context.executionId,
          }
        : {}),
    };
    const previous = readRefusedFetches(this.workspacePath, this.taskId);
    const record = RefusedFetchRecord1.parse({
      formatVersion: 'refused-fetch-record-1',
      taskId: this.taskId,
      updatedAt: entry.at,
      entries: [...previous.entries, entry].slice(-1_000),
    });
    const target = join(resolve(this.workspacePath), REFUSED_FETCHES_PATH);
    mkdirSync(dirname(target), { recursive: true });
    const temp = `${target}.${randomUUID()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
    renameSync(temp, target);
  }
}

/** Read the task's refused-fetch record, or an empty one. */
export function readRefusedFetches(workspacePath: string, taskId: string): RefusedFetchRecord1 {
  const path = join(resolve(workspacePath), REFUSED_FETCHES_PATH);
  if (!existsSync(path)) {
    return {
      formatVersion: 'refused-fetch-record-1',
      taskId,
      updatedAt: new Date().toISOString(),
      entries: [],
    };
  }
  const parsed = RefusedFetchRecord1.parse(JSON.parse(readFileSync(path, 'utf8')));
  if (parsed.taskId !== taskId) {
    throw new Error(`${REFUSED_FETCHES_PATH} belongs to task ${parsed.taskId}, not ${taskId}`);
  }
  return parsed;
}
