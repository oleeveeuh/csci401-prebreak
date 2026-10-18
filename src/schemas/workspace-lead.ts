/**
 * Workspace Lead (PB-016) files inside a stakeholder-research-1 workspace.
 * The Lead's own plan schema is added with planning; this module starts with
 * the open-questions file PB-010 creates as an empty scaffold.
 */
import { z } from 'zod';
import { OpenQuestion } from './evidence.js';
import { RequestId } from './research-request.js';

/** `plan/open-questions.json`: PB-010 creates it empty; the Lead appends to it. */
export const OpenQuestionsFile = z.strictObject({
  taskId: RequestId,
  questions: z.array(OpenQuestion),
});
export type OpenQuestionsFile = z.infer<typeof OpenQuestionsFile>;
