/**
 * PB-076: add a document a person saved in a browser to a task workspace
 * as a captured source, with its original URL, the words "supplied by
 * hand", who supplied it, and when.
 *
 *   corepack pnpm build
 *   node scripts/lead-supply-document.mjs <workspace-path> \
 *     --file <path-to-saved-file> --url <original-url> --supplied-by <who> \
 *     [--display-name <name>] [--publisher <name>] [--as-of YYYY-MM-DD] \
 *     [--licence <note>]
 *
 * The bytes go through the same content-addressed capture store as a
 * fetch (PB-064), so extraction and verification treat the copy exactly
 * like a captured page; the record names it as supplied by hand. The
 * saved file's modification time is its retrieval time. Identical bytes
 * are stored once. The lead lock is held while the manifest is written,
 * so this never interleaves with a running drive.
 *
 * It refuses when dist/ is missing or older than src/
 * (scripts/dist-freshness.mjs). After supplying, run `npm run lead:follow-up` under its own
 * authorization to research the fields that were waiting on it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { requireFreshDist } from './dist-freshness.mjs';

// dist/ is imported only once it is known to be built from this src/.
requireFreshDist(fileURLToPath(new URL('../', import.meta.url)), [
  'dist/orchestration/source-capture.js',
  'dist/orchestration/lead-lock.js',
]);
const { addSuppliedSource, captureCitation } =
  await import('../dist/orchestration/source-capture.js');
const { acquireLeadLock } = await import('../dist/orchestration/lead-lock.js');

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const VALUE_FLAGS = new Set([
  '--file',
  '--url',
  '--supplied-by',
  '--display-name',
  '--publisher',
  '--as-of',
  '--licence',
]);
const usage =
  'usage: lead-supply-document.mjs <workspace-path> --file <path> --url <url> ' +
  '--supplied-by <who> [--display-name <name>] [--publisher <name>] ' +
  '[--as-of YYYY-MM-DD] [--licence <note>]';
const fail = (message) => {
  console.error(message);
  process.exit(2);
};

const workspacePath = args.find((arg, i) => !arg.startsWith('--') && !VALUE_FLAGS.has(args[i - 1]));
const filePath = flag('--file');
const url = flag('--url');
const suppliedBy = flag('--supplied-by');
if (
  workspacePath === undefined ||
  filePath === undefined ||
  url === undefined ||
  suppliedBy === undefined
)
  fail(usage);
const workspace = resolve(workspacePath);
if (!existsSync(join(workspace, 'inputs/research-request.json')))
  fail(`no inputs/research-request.json in ${workspace}; nothing was saved`);
if (!existsSync(filePath))
  fail(`the supplied file ${resolve(filePath)} does not exist; nothing was saved`);

const request = JSON.parse(readFileSync(join(workspace, 'inputs/research-request.json'), 'utf8'));
const taskId = request.taskId;

// Hold the Lead's lock: a running drive writes the same captured manifest.
const lock = acquireLeadLock(workspace);
if (!lock.ok) fail(`the workspace is locked: ${lock.message}`);
try {
  const outcome = addSuppliedSource(workspace, taskId, {
    filePath: resolve(filePath),
    url,
    suppliedBy,
    ...(flag('--display-name') !== undefined ? { displayName: flag('--display-name') } : {}),
    ...(flag('--publisher') !== undefined ? { publisher: flag('--publisher') } : {}),
    ...(flag('--as-of') !== undefined ? { asOf: flag('--as-of') } : {}),
    ...(flag('--licence') !== undefined ? { licence: flag('--licence') } : {}),
  });
  if (!outcome.ok) fail(`${outcome.reason}`);
  const { record, repeated } = outcome;
  const cite = captureCitation(record, taskId);
  console.log(
    `${repeated ? 'Already captured (identical bytes); the record stands' : 'Captured'}: ` +
      `${record.displayName} → ${record.storedPath}`,
  );
  console.log(
    `  documentId ${record.documentId}, sha256 ${record.sha256}, ${record.sizeBytes} bytes, ` +
      `retrieved ${record.retrievedAt}`,
  );
  console.log(
    `  ${record.supplied.how} by ${record.supplied.by} at ${record.supplied.at}; ` +
      `original URL ${record.url}`,
  );
  console.log(`  cite: ${JSON.stringify(cite)}`);
  console.log('Next: npm run lead:follow-up <workspace> --bundle <dir> --authorization <file>');
} finally {
  lock.release();
}
