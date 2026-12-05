/**
 * Code review fix: the guard's address check holds for the connection itself.
 * Before, a hostname was resolved for the check and then resolved again by
 * fetch at connect time, so a DNS answer that changed between the two (DNS
 * rebinding) reached a private address. Loopback servers only; the resolver
 * is scripted, so no public DNS or site is contacted.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { guardedFetch, type GuardedCapture, type Resolver } from '../../src/tools/guarded-fetch.js';
import { startLoopback, type LoopbackServer } from '../helpers/loopback-server.js';

const servers: LoopbackServer[] = [];
const raw: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const server of raw.splice(0)) await new Promise((done) => server.close(done));
});

const PUBLIC = '93.184.216.34';

function options(resolve: Resolver, allowLoopback: boolean) {
  const captured: GuardedCapture[] = [];
  return {
    captured,
    options: {
      maxBytes: 100_000,
      timeoutMs: 5_000,
      maxRedirects: 2,
      allowLoopback,
      capture: (capture: GuardedCapture) => {
        captured.push(capture);
      },
      resolve,
    },
  };
}

describe('review fix: DNS rebinding cannot reach a private address', () => {
  it('refuses a host that answers the check public and the connection with loopback', async () => {
    const server = await startLoopback({ '/secret': { body: 'internal' } });
    servers.push(server);
    const port = new URL(server.url).port;
    const answers = [PUBLIC, '127.0.0.1'];
    let calls = 0;
    const rebinding: Resolver = async () => {
      const address = answers[Math.min(calls, answers.length - 1)]!;
      calls += 1;
      return [{ address, family: 4 }];
    };
    const { captured, options: guard } = options(rebinding, false);
    const result = await guardedFetch('web-fetch', `http://rebind.test:${port}/secret`, guard);
    expect(result).toMatchObject({ outcome: 'refused', reason: 'private-address' });
    expect(result.outcome === 'refused' && result.detail).toContain('at connect time');
    expect(calls).toBe(2);
    expect(server.requests).toHaveLength(0);
    expect(captured).toHaveLength(0);
  });

  it('refuses when any connect-time address is private, even beside a public one', async () => {
    const server = await startLoopback({ '/secret': { body: 'internal' } });
    servers.push(server);
    const port = new URL(server.url).port;
    let calls = 0;
    const mixed: Resolver = async () => {
      calls += 1;
      return calls === 1
        ? [{ address: PUBLIC, family: 4 }]
        : [
            { address: PUBLIC, family: 4 },
            { address: '169.254.169.254', family: 4 },
          ];
    };
    const { options: guard } = options(mixed, false);
    const result = await guardedFetch('web-fetch', `http://mixed.test:${port}/secret`, guard);
    expect(result).toMatchObject({ outcome: 'refused', reason: 'private-address' });
    expect(server.requests).toHaveLength(0);
  });

  it('connects through the vetted answer: a pinned hostname reaches the address it was checked at', async () => {
    const server = await startLoopback({
      '/page': { headers: { 'content-type': 'text/html' }, body: '<p>zoning</p>' },
    });
    servers.push(server);
    const port = new URL(server.url).port;
    const seen: string[] = [];
    const pinned: Resolver = async (hostname) => {
      seen.push(hostname);
      return [{ address: '127.0.0.1', family: 4 }];
    };
    const { captured, options: guard } = options(pinned, true);
    const result = await guardedFetch('web-fetch', `http://pinned.test:${port}/page`, guard);
    expect(result).toMatchObject({ outcome: 'fetched', status: 200, text: '<p>zoning</p>' });
    // Once for the check, once for the socket: both through the guard.
    expect(seen).toEqual(['pinned.test', 'pinned.test']);
    expect(server.requests[0]?.headers.host).toBe(`pinned.test:${port}`);
    expect(captured).toHaveLength(1);
  });

  it('decodes a gzip reply as fetch did, and bounds the decoded bytes', async () => {
    const text = 'setback '.repeat(2_000);
    const server: Server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
      response.end(gzipSync(text));
    });
    raw.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const loopback: Resolver = async () => [{ address: '127.0.0.1', family: 4 }];
    const { options: guard } = options(loopback, true);
    const ok = await guardedFetch('web-fetch', `http://gz.test:${port}/`, guard);
    expect(ok).toMatchObject({ outcome: 'fetched', byteLength: text.length, text });
    // The compressed reply is small; the decoded one is over this limit.
    const tight = await guardedFetch('web-fetch', `http://gz.test:${port}/`, {
      ...guard,
      maxBytes: 1_000,
    });
    expect(tight).toMatchObject({ outcome: 'refused', reason: 'too-large' });
  });

  it('refuses loopback at connect time unless the tests opted in', async () => {
    const server = await startLoopback({ '/page': { body: 'x' } });
    servers.push(server);
    const port = new URL(server.url).port;
    const loopback: Resolver = async () => [{ address: '127.0.0.1', family: 4 }];
    const { options: guard } = options(loopback, false);
    const result = await guardedFetch('web-fetch', `http://local.test:${port}/page`, guard);
    expect(result).toMatchObject({ outcome: 'refused', reason: 'private-address' });
    expect(server.requests).toHaveLength(0);
  });
});
