/**
 * PB-061: console formatting for scripts/run-evaluation-case.mjs, kept in its
 * own module so it can be tested without the compiled build (CI runs the
 * tests before `build`).
 */

/**
 * One run-record metric as the console prints it. Most metrics are
 * `{ value, reason?, floor? }`; `failedFieldIds` is a plain list of field IDs
 * and prints as that list, or `none` when it is empty.
 */
export function formatMetric(metric) {
  if (Array.isArray(metric)) return metric.length === 0 ? 'none' : metric.join(', ');
  if (metric.value === 'unavailable') return `unavailable (${metric.reason})`;
  return `${metric.value}${metric.floor ? ' (floor)' : ''}`;
}
