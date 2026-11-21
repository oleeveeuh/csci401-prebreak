/**
 * web_search against a local loopback endpoint only (PB-063). The fixture
 * page uses the DuckDuckGo HTML results format the default endpoint serves;
 * no public site is contacted.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SEARCH_ENDPOINT, makeWebSearchTool } from '../../src/tools/web-search.js';
import { type GuardedCapture } from '../../src/tools/guarded-fetch.js';
import { startLoopback, type LoopbackServer } from '../helpers/loopback-server.js';

const servers: LoopbackServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

const RESULT_PAGE = `<html><body>
<div class="result">
  <a rel="nofollow" class="result__a" href="https://example.com/planning">Planning &amp; zoning page</a>
  <a class="result__snippet">The <b>zoning</b> code for the district.</a>
</div>
<div class="result">
  <a rel="nofollow" class="result__a" href="https://example.org/ordinance">Ordinance 2026</a>
  <a class="result__snippet">An ordinance amending uses.</a>
</div>
</body></html>`;

function tool(endpointPrefix: string, options: { maxBytes?: number } = {}) {
  const captured: GuardedCapture[] = [];
  const impl = makeWebSearchTool({
    capture: (capture) => {
      captured.push(capture);
    },
    endpointPrefix,
    allowLoopback: true,
    ...options,
  });
  return { run: (input: unknown) => impl.execute!(input), captured };
}

describe('PB-063: web_search (loopback only)', () => {
  it('queries the endpoint with the encoded search and parses the results', async () => {
    const server = await startLoopback({
      '/search?q=zoning%20%26%20setbacks': {
        headers: { 'content-type': 'text/html' },
        body: RESULT_PAGE,
      },
    });
    servers.push(server);
    const { run, captured } = tool(`${server.url}/search?q=`);
    const result = (await run({ query: 'zoning & setbacks' })) as {
      outcome: string;
      query: string;
      results: { title: string; url: string; snippet: string }[];
      resultCount: number;
    };
    expect(result.outcome).toBe('searched');
    expect(result.query).toBe('zoning & setbacks');
    // The query was URL-encoded on the wire.
    expect(server.requests[0]?.path).toBe('/search?q=zoning%20%26%20setbacks');
    expect(result.results).toEqual([
      {
        title: 'Planning & zoning page',
        url: 'https://example.com/planning',
        snippet: 'The zoning code for the district.',
      },
      {
        title: 'Ordinance 2026',
        url: 'https://example.org/ordinance',
        snippet: 'An ordinance amending uses.',
      },
    ]);
    expect(result.resultCount).toBe(2);
    expect(captured[0]).toMatchObject({ kind: 'web-search', byteLength: RESULT_PAGE.length });
  });

  it('reports zero results honestly when the page has none', async () => {
    const server = await startLoopback({
      '/search?q=rare%20query': {
        headers: { 'content-type': 'text/html' },
        body: '<html><body>nothing found</body></html>',
      },
    });
    servers.push(server);
    const { run, captured } = tool(`${server.url}/search?q=`);
    const result = (await run({ query: 'rare query' })) as {
      outcome: string;
      results: unknown[];
      resultCount: number;
    };
    expect(result.outcome).toBe('searched');
    expect(result.results).toEqual([]);
    expect(result.resultCount).toBe(0);
    expect(captured).toHaveLength(1);
  });

  it('refuses a private endpoint before connecting', async () => {
    const { run, captured } = tool('http://10.0.0.9/search?q=');
    const result = (await run({ query: 'x' })) as { outcome: string; reason: string };
    expect(result).toMatchObject({ outcome: 'refused', reason: 'private-address' });
    expect(captured).toHaveLength(0);
  });

  it('refuses an oversized results page without parsing it', async () => {
    const server = await startLoopback({
      '/search?q=x': { headers: { 'content-type': 'text/html' }, body: 'z'.repeat(5000) },
    });
    servers.push(server);
    const { run, captured } = tool(`${server.url}/search?q=`, { maxBytes: 1000 });
    const result = (await run({ query: 'x' })) as { outcome: string; reason: string };
    expect(result).toMatchObject({ outcome: 'refused', reason: 'too-large' });
    expect(captured).toHaveLength(0);
  });

  it('keeps the shipped default endpoint definition honest', () => {
    expect(DEFAULT_SEARCH_ENDPOINT).toBe('https://html.duckduckgo.com/html/?q=');
  });
});
