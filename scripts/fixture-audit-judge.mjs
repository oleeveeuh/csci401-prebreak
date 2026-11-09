/**
 * A deterministic, offline AuditJudge for PB-041 tests and demonstrations.
 * It applies fixed rules, not legal judgment, and calls no model.
 *
 * Modes:
 * - `rules` (default): escalates a conclusion resting only on secondary or
 *   commercial sources (`authority-level`), and sends back an observed
 *   conclusion whose statement reads as a prediction (`fact-inference-boundary`).
 *   Everything else is sound.
 * - `sound`: every conclusion is sound.
 * - `malformed`: returns an answer that fails validation.
 * - `throws`: the judge throws.
 */
const WEAK_AUTHORITY = new Set(['secondary-source', 'commercial-database']);
const PREDICTIVE = /\b(will|likely|should be approved|expect(ed)?)\b/i;

export function fixtureAuditJudge({ mode = 'rules' } = {}) {
  return {
    name: 'fixture-audit-judge',
    version: '1',
    reviewConclusion(request) {
      if (mode === 'throws') throw new Error('fixture judge timed out');
      if (mode === 'malformed')
        return { outcome: 'redo', rationale: 'missing code and instruction' };
      if (mode === 'sound') return { outcome: 'sound', rationale: 'fixture: sound' };
      const { conclusion, evidence } = request;
      if (evidence.length > 0 && evidence.every((e) => WEAK_AUTHORITY.has(e.source.authority))) {
        return {
          outcome: 'escalate',
          code: 'authority-level',
          rationale:
            'every cited source is secondary or commercial; a person must confirm the authority',
        };
      }
      if (conclusion.basis === 'observed' && PREDICTIVE.test(conclusion.statement)) {
        return {
          outcome: 'redo',
          code: 'fact-inference-boundary',
          rationale: 'the statement predicts an outcome but is marked observed',
          instruction: 'Restate it as a flagged judgment, or keep only what the evidence states.',
        };
      }
      return { outcome: 'sound', rationale: 'fixture: no rule applies' };
    },
  };
}
