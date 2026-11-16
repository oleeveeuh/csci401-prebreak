/**
 * Runs the loopback Messages API helper (tests/harness/helpers/
 * review-loopback-server.mjs) for the length of one callback and hands the
 * callback its endpoint. The server is a sibling subprocess on 127.0.0.1: no
 * external network, no credentials.
 */
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPER = join(
  dirname(fileURLToPath(import.meta.url)),
  '../harness/helpers/review-loopback-server.mjs',
);

export async function withReviewLoopbackServer(
  status: number,
  run: (endpoint: string) => Promise<void>,
): Promise<void> {
  const server = spawn(process.execPath, [HELPER, String(status)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const portLine = new Promise<string>((resolve, reject) => {
    server.stdout.on('data', (chunk: Buffer) => {
      const match = /PORT=(\d+)/.exec(chunk.toString('utf8'));
      if (match) resolve(`http://127.0.0.1:${match[1]}/v1/messages`);
    });
    server.on('error', reject);
  });
  try {
    const endpoint = await Promise.race([
      portLine,
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error('loopback helper did not start')), 10_000),
      ),
    ]);
    await run(endpoint);
  } finally {
    server.kill();
  }
}
