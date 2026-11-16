/**
 * PB-049 test helper: a minimal loopback Messages API server, run as its own
 * subprocess by tests that exercise the support reviewer's default child
 * bridge end to end. It never touches an external network and holds no
 * credentials; the response envelope is a fixed synthetic message.
 *
 * The server runs as a SUBPROCESS (not in the test process) on purpose: on
 * some macOS configurations a process cannot open a TCP connection to a
 * loopback listener owned by its own parent, which would hang the spawned
 * bridge child. Sibling processes are unaffected everywhere.
 *
 * Usage: node review-loopback-server.mjs [status] [delayMs]
 * With a delay the reply is held back that long, for timeout tests.
 * Prints "PORT=<n>" when listening; serves until stdout is closed (the
 * parent's death) or SIGTERM, whichever comes first.
 */
import { createServer } from 'node:http';
import process from 'node:process';
import { setTimeout } from 'node:timers';

const status = Number(process.argv[2] ?? 200);
const delayMs = Number(process.argv[3] ?? 0);
const envelope = {
  id: 'msg_loopback',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-5-5',
  stop_reason: 'end_turn',
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        outcome: 'supports',
        rationale: 'the loopback passage states the parcel is zoned R-1.',
      }),
    },
  ],
  usage: { input_tokens: 1000, output_tokens: 100 },
};

const server = createServer((req, res) => {
  req.on('data', () => undefined);
  req.on('end', () => {
    const body = status === 200 ? JSON.stringify(envelope) : JSON.stringify({ error: 'denied' });
    setTimeout(() => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body);
    }, delayMs);
  });
  req.on('error', () => res.destroy());
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`PORT=${server.address().port}\n`);
});
process.on('SIGTERM', () => process.exit(0));
