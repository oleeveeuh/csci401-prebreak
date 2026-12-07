/**
 * web_fetch against a local loopback server only (PB-063). No public site
 * is contacted; refusals of private addresses never open a socket.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeWebFetchTool, type WebFetchToolOptions } from '../../src/tools/web-fetch.js';
import { isPublicAddress, type GuardedCapture } from '../../src/tools/guarded-fetch.js';
import { startLoopback, type LoopbackServer } from '../helpers/loopback-server.js';

const servers: LoopbackServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

const PDF_BYTES = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0x0a]);

function tool(options: Partial<WebFetchToolOptions> = {}) {
  const captured: GuardedCapture[] = [];
  const impl = makeWebFetchTool({
    capture: (capture) => {
      captured.push(capture);
    },
    allowLoopback: true,
    ...options,
  });
  return { run: (input: unknown) => impl.execute!(input), captured };
}

describe('PB-063: web_fetch (loopback only)', () => {
  it('fetches a page, decodes the text, and captures the bytes before returning', async () => {
    const server = await startLoopback({
      '/page': {
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<html>zoning</html>',
      },
    });
    servers.push(server);
    const { run, captured } = tool();
    const result = (await run({ url: `${server.url}/page` })) as {
      outcome: string;
      finalUrl: string;
      status: number;
      contentType: string | null;
      byteLength: number;
      fetchedAt: string;
      text: string | null;
    };
    expect(result.outcome).toBe('fetched');
    expect(result.finalUrl).toBe(`${server.url}/page`);
    expect(result.status).toBe(200);
    expect(result.contentType).toBe('text/html');
    // PB-069: one window of numbered lines (`<line>	<text>`), an HTML page
    // shown as its readable text (html-text.ts).
    expect(result.text).toBe('1\tzoning');
    expect(result.fetchedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // Capture happened first and holds the same bytes as a PB-064 record.
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      kind: 'web-fetch',
      finalUrl: `${server.url}/page`,
      contentType: 'text/html',
      byteLength: 19,
    });
    expect(new TextDecoder().decode(captured[0]!.bytes)).toBe('<html>zoning</html>');
  });

  it('review fix: reads a legacy-encoded HTML page as its encoding', async () => {
    const server = await startLoopback({
      '/legacy': {
        headers: { 'content-type': 'text/html; charset=windows-1252' },
        body: Uint8Array.from(
          [...'<html><p>Zone r\u00e9sidentielle \u2013 20 ft</p></html>'].map((c) =>
            c === '\u2013' ? 0x96 : c.charCodeAt(0),
          ),
        ),
      },
    });
    servers.push(server);
    const { run } = tool();
    const result = (await run({ url: `${server.url}/legacy` })) as { text: string };
    expect(result.text).toContain('Zone résidentielle – 20 ft');
    expect(result.text).not.toContain('\uFFFD');
  });

  it('accepts JSON and captures it', async () => {
    const server = await startLoopback({
      '/data.json': { headers: { 'content-type': 'application/json' }, body: '{"a":1}' },
    });
    servers.push(server);
    const { run, captured } = tool();
    const result = (await run({ url: `${server.url}/data.json` })) as {
      outcome: string;
      text: string | null;
    };
    expect(result).toMatchObject({ outcome: 'fetched', text: '1\t{"a":1}' });
    expect(captured[0]?.contentType).toBe('application/json');
  });

  it('accepts a PDF as bytes with no text', async () => {
    const server = await startLoopback({
      '/doc.pdf': { headers: { 'content-type': 'application/pdf' }, body: PDF_BYTES },
    });
    servers.push(server);
    const { run, captured } = tool();
    const result = (await run({ url: `${server.url}/doc.pdf` })) as {
      outcome: string;
      contentType: string | null;
      text: string | null;
    };
    expect(result.outcome).toBe('fetched');
    expect(result.contentType).toBe('application/pdf');
    expect(result.text).toBeNull();
    expect(captured[0]?.byteLength).toBe(PDF_BYTES.byteLength);
    expect(Array.from(captured[0]!.bytes)).toEqual(Array.from(PDF_BYTES));
  });

  it('refuses an oversized reply without capturing or returning content', async () => {
    const big = 'y'.repeat(4000);
    const server = await startLoopback({
      '/big': { headers: { 'content-type': 'text/plain' }, body: big },
    });
    servers.push(server);
    const { run, captured } = tool({ maxBytes: 1000 });
    const result = (await run({ url: `${server.url}/big` })) as {
      outcome: string;
      reason: string;
    };
    expect(result.outcome).toBe('refused');
    expect(result.reason).toBe('too-large');
    expect(captured).toHaveLength(0);
  });

  it('refuses a declared Content-Length over the limit without reading the body', async () => {
    const server = await startLoopback({
      '/declared': {
        headers: { 'content-type': 'text/plain', 'content-length': '99999' },
        body: 'short',
      },
    });
    servers.push(server);
    const { run, captured } = tool({ maxBytes: 1000 });
    const result = (await run({ url: `${server.url}/declared` })) as {
      outcome: string;
      reason: string;
    };
    expect(result.outcome).toBe('refused');
    expect(result.reason).toBe('too-large');
    expect(captured).toHaveLength(0);
  });

  it.each([
    'http://10.0.0.1/x',
    'http://172.16.0.9/x',
    'http://192.168.1.4/x',
    'http://169.254.169.254/latest/meta-data/',
    'http://0.0.0.0/x',
    'http://100.64.1.1/x',
    'https://[fe80::1]/x',
    'https://[fd00::1]/x',
    // URL normalization writes IPv4-mapped IPv6 tails in HEX, so the hex
    // forms must be judged exactly like their dotted spellings (PB-063
    // review): both of these are loopback and 10.0.0.1 in disguise.
    'https://[::ffff:127.0.0.1]/x',
    'https://[::ffff:a00:1]/x',
    'https://[0:0:0:0:0:ffff:7f00:1]/x',
    // The deprecated IPv4-compatible form carries loopback too.
    'https://[::7f00:1]/x',
    'https://[::127.0.0.1]/x',
  ])('refuses the private address %s before any connection', async (url) => {
    const fetch = vi.fn();
    const { run, captured } = tool({ fetchImpl: fetch as unknown as typeof globalThis.fetch });
    const result = (await run({ url })) as { outcome: string; reason: string };
    expect(result.outcome).toBe('refused');
    expect(result.reason).toBe('private-address');
    expect(fetch).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it('judges IPv4-mapped public IPv6 literals public, and refuses garbage literals', () => {
    expect(isPublicAddress('::ffff:8.8.8.8')).toBe(true);
    expect(isPublicAddress('::ffff:808:808')).toBe(true); // 8.8.8.8 in hex
    expect(isPublicAddress('::ffff:7f00:1')).toBe(false); // 127.0.0.1 in hex
    expect(isPublicAddress('::ffff:a00:1')).toBe(false); // 10.0.0.1 in hex
    expect(isPublicAddress('::7f00:1')).toBe(false); // IPv4-compatible form
    expect(isPublicAddress('2001:db8::1')).toBe(false);
    expect(isPublicAddress('2606:4700::1111')).toBe(true);
    expect(isPublicAddress('not-an-address')).toBe(false);
  });

  it('refuses a refusal detail the schemas could not carry, as a bounded refusal', async () => {
    // A hostile server sends a Content-Type header longer than the output
    // schema's detail cap; the refusal must stay a refusal (PB-063 review).
    const { run, captured } = tool({
      fetchImpl: (async () =>
        new Response('x', {
          status: 200,
          headers: { 'content-type': `boundary=${'z'.repeat(2000)}` },
        })) as unknown as typeof globalThis.fetch,
    });
    const result = (await run({ url: 'https://9.9.9.9/x' })) as {
      outcome: string;
      reason: string;
      detail: string;
    };
    expect(result.outcome).toBe('refused');
    expect(result.detail.length).toBeLessThanOrEqual(512);
    expect(captured).toHaveLength(0);
  });

  it('refuses a mid-body connection failure instead of throwing', async () => {
    const { run, captured } = tool({
      fetchImpl: (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('half '));
              controller.error(new Error('connection reset'));
            },
          }),
          { status: 200, headers: { 'content-type': 'text/plain' } },
        )) as unknown as typeof globalThis.fetch,
    });
    const result = (await run({ url: 'https://9.9.9.9/x' })) as {
      outcome: string;
      reason: string;
    };
    expect(result.outcome).toBe('refused');
    expect(result.reason).toBe('network-error');
    expect(captured).toHaveLength(0);
  });

  it('refuses loopback unless the tests opted in', async () => {
    const server = await startLoopback({ '/x': { body: 'hi' } });
    servers.push(server);
    const strict = makeWebFetchTool({ capture: () => {}, allowLoopback: false });
    const result = (await strict.execute!({ url: `${server.url}/x` })) as {
      outcome: string;
      reason: string;
    };
    expect(result.outcome).toBe('refused');
    expect(result.reason).toBe('private-address');
  });

  it('refuses non-http schemes and URLs with credentials', async () => {
    const { run } = tool();
    const ftp = (await run({ url: 'ftp://example.com/file' })) as {
      outcome: string;
      reason: string;
    };
    expect(ftp).toMatchObject({ outcome: 'refused', reason: 'disallowed-scheme' });
    const creds = (await run({ url: 'https://user:pass@example.com/file' })) as {
      outcome: string;
      reason: string;
    };
    expect(creds).toMatchObject({ outcome: 'refused', reason: 'disallowed-url' });
  });

  it('refuses disallowed content types', async () => {
    const server = await startLoopback({
      '/img': { headers: { 'content-type': 'image/png' }, body: 'not an image' },
    });
    servers.push(server);
    const { run, captured } = tool();
    const result = (await run({ url: `${server.url}/img` })) as {
      outcome: string;
      reason: string;
    };
    expect(result).toMatchObject({ outcome: 'refused', reason: 'disallowed-content-type' });
    expect(captured).toHaveLength(0);
  });

  it('PB-076: a refusal carries the HTTP status, recorded before the reply goes back', async () => {
    const server = await startLoopback({
      '/denied': { status: 403, headers: { 'content-type': 'text/plain' }, body: 'denied' },
      '/gone': { status: 404, headers: { 'content-type': 'text/plain' }, body: 'gone' },
    });
    servers.push(server);
    const recorded: { url: string; reason: string; status?: number }[] = [];
    const { run } = tool({
      refusals: (refusal) =>
        recorded.push({
          url: refusal.url,
          reason: refusal.reason,
          ...(refusal.status !== undefined ? { status: refusal.status } : {}),
        }),
    });
    const denied = (await run({ url: `${server.url}/denied` })) as {
      outcome: string;
      reason: string;
      status?: number;
    };
    expect(denied).toMatchObject({ outcome: 'refused', reason: 'http-error', status: 403 });
    const gone = (await run({ url: `${server.url}/gone` })) as { status?: number };
    expect(gone).toMatchObject({ outcome: 'refused', reason: 'http-error', status: 404 });
    // The sink saw both, with the status.
    expect(recorded).toEqual([
      { url: `${server.url}/denied`, reason: 'http-error', status: 403 },
      { url: `${server.url}/gone`, reason: 'http-error', status: 404 },
    ]);
  });

  it('follows a redirect hop and re-checks it', async () => {
    const server = await startLoopback({
      '/jump': { status: 302, headers: { location: '/final' }, body: '' },
      '/final': { headers: { 'content-type': 'text/plain' }, body: 'landed' },
    });
    servers.push(server);
    const { run, captured } = tool();
    const result = (await run({ url: `${server.url}/jump` })) as {
      outcome: string;
      finalUrl: string;
      text: string | null;
    };
    expect(result).toMatchObject({
      outcome: 'fetched',
      finalUrl: `${server.url}/final`,
      text: '1\tlanded',
    });
    expect(captured[0]?.finalUrl).toBe(`${server.url}/final`);
  });

  it('refuses a redirect chain that exceeds the limit', async () => {
    const server = await startLoopback({
      '/loop': { status: 302, headers: { location: '/loop' }, body: '' },
    });
    servers.push(server);
    const { run, captured } = tool({ maxRedirects: 2 });
    const result = (await run({ url: `${server.url}/loop` })) as {
      outcome: string;
      reason: string;
    };
    expect(result).toMatchObject({ outcome: 'refused', reason: 'too-many-redirects' });
    expect(captured).toHaveLength(0);
  });

  it('refuses an https→http redirect downgrade and a redirect to a private address', async () => {
    // No sockets: the first hop's address is a public literal, the fake
    // fetch replies with the redirect, and the guard refuses the target.
    const downgrade = tool({
      fetchImpl: (async () =>
        new Response('', {
          status: 302,
          headers: { location: 'http://9.9.9.9/x' },
        })) as unknown as typeof globalThis.fetch,
    });
    const result = (await downgrade.run({ url: 'https://9.9.9.9/x' })) as {
      outcome: string;
      reason: string;
    };
    expect(result).toMatchObject({ outcome: 'refused', reason: 'redirect-downgrade' });
    expect(downgrade.captured).toHaveLength(0);

    const toPrivate = tool({
      fetchImpl: (async () =>
        // Same-scheme redirect, so the downgrade rule does not fire first and
        // the private-address check on the target is what refuses.
        new Response('', {
          status: 302,
          headers: { location: 'https://10.9.9.9/x' },
        })) as unknown as typeof globalThis.fetch,
    });
    const refused = (await toPrivate.run({ url: 'https://9.9.9.9/x' })) as {
      outcome: string;
      reason: string;
    };
    expect(refused).toMatchObject({ outcome: 'refused', reason: 'private-address' });
    expect(toPrivate.captured).toHaveLength(0);
  });

  it('fails closed when the capture sink fails: the content is not returned', async () => {
    const server = await startLoopback({
      '/page': { headers: { 'content-type': 'text/plain' }, body: 'secret-ish' },
    });
    servers.push(server);
    const { run } = tool({
      capture: () => {
        throw new Error('capture store unavailable');
      },
      allowLoopback: true,
    });
    await expect(run({ url: `${server.url}/page` })).rejects.toThrow('capture store unavailable');
  });
});
