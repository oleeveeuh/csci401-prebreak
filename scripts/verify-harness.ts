/**
 * Verify the installed DeepSeek Harness: Node version, exact package pin,
 * headless profile composition, required capabilities, sandbox restriction
 * to workspace-write, and a clean SDK profile start.
 *
 * Usage: pnpm verify:harness
 *
 * Requires no model credentials and no network.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runVerification, resolveDshBin } from '../src/harness/verify-installation.js';

const bin = resolveDshBin();
if (!bin.ok) {
  console.error(`FAIL: ${bin.detail}`);
  process.exit(1);
}

const dshHome = mkdtempSync(join(tmpdir(), 'prebreak-verify-dsh-'));
try {
  const report = runVerification({ dshBin: bin.bin, dshHome });
  for (const check of report.checks) {
    console.log(`${check.ok ? 'PASS' : 'FAIL'}  ${check.name}: ${check.detail}`);
  }
  if (report.passed) {
    console.log(`\nDeepSeek Harness verification passed (home: ${dshHome}).`);
  } else {
    console.error('\nDeepSeek Harness verification FAILED. Fix the FAIL lines above and re-run.');
    process.exitCode = 1;
  }
} finally {
  rmSync(dshHome, { recursive: true, force: true });
}
