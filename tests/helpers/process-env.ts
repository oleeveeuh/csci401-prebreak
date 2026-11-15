/**
 * Snapshot/restore for process.env in tests that touch environment-driven
 * configuration (e.g. the Langfuse sink), so one test's keys never leak
 * into another.
 */
const snapshot: Record<string, string | undefined> = {};

export function snapshotProcessEnv(): void {
  for (const [key, value] of Object.entries(process.env)) snapshot[key] = value;
}

export function restoreProcessEnv(): void {
  const current = new Set(Object.keys(process.env));
  for (const key of current) {
    if (!(key in snapshot)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
