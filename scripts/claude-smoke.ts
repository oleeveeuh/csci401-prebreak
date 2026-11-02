import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { claudeSmokePlan, runClaudeSmoke } from '../src/harness/claude-smoke.js';

const args = process.argv.slice(2);
const projectRoot = fileURLToPath(new URL('../', import.meta.url));
if (args.length === 0 || (args.length === 1 && args[0] === '--dry-run')) {
  console.log(JSON.stringify(claudeSmokePlan(), null, 2));
} else if (args.length === 1 && args[0] === '--live') {
  try {
    const envPath = join(projectRoot, '.env');
    if (existsSync(envPath)) loadEnvFile(envPath);
    const result = await runClaudeSmoke({
      projectRoot,
      apiKey: process.env['ANTHROPIC_API_KEY'] ?? '',
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'validated') process.exitCode = 1;
  } catch {
    console.error(
      'Claude smoke test stopped. Check ANTHROPIC_API_KEY and local .claude-smoke-attempt.json / .claude-smoke-receipt.json. An existing attempt is intentionally never retried automatically.',
    );
    process.exitCode = 1;
  }
} else {
  console.error('Usage: pnpm claude:smoke [--dry-run | --live]');
  process.exitCode = 1;
}
