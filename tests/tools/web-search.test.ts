/**
 * web_search against a local loopback endpoint only (PB-063). The fixture
 * page uses the DuckDuckGo HTML results format the default endpoint serves;
 * no public site is contacted.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SEARCH_ENDPOINT,
  makeWebSearchTool,
  resultTarget,
} from '../../src/tools/web-search.js';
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

function tool(endpointPrefix: string, options: { maxBytes?: number; maxResults?: number } = {}) {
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

  it('pairs each snippet with its own result even when one result lacks its snippet', async () => {
    // The first result has no snippet anchor; pairing by position would
    // shift every later snippet onto the wrong result (PB-063 review).
    const gapped = `<html><body>
      <a class="result__a" href="https://one.example/a">First</a>
      <a class="result__a" href="https://two.example/b">Second</a>
      <a class="result__snippet">the second result's own snippet</a>
    </body></html>`;
    const server = await startLoopback({
      '/search?q=gap': { headers: { 'content-type': 'text/html' }, body: gapped },
    });
    servers.push(server);
    const { run } = tool(`${server.url}/search?q=`);
    const result = (await run({ query: 'gap' })) as {
      results: { url: string; snippet: string }[];
    };
    expect(result.results).toEqual([
      { title: 'First', url: 'https://one.example/a', snippet: '' },
      {
        title: 'Second',
        url: 'https://two.example/b',
        snippet: "the second result's own snippet",
      },
    ]);
  });

  it('decodes escaped entities once, not twice', async () => {
    // On the wire the title reads "Tom &amp;amp; Jerry": one decode pass
    // must yield "Tom &amp; Jerry", not "Tom & Jerry" (PB-063 review).
    const escaped = `<html><body><a class="result__a" href="https://x.example/t">Tom &amp;amp; Jerry</a></body></html>`;
    const server = await startLoopback({
      '/search?q=tom': { headers: { 'content-type': 'text/html' }, body: escaped },
    });
    servers.push(server);
    const { run } = tool(`${server.url}/search?q=`);
    const result = (await run({ query: 'tom' })) as { results: { title: string }[] };
    expect(result.results[0]?.title).toBe('Tom &amp; Jerry');
  });

  it('clamps a configured maxResults above the schema cap instead of throwing', async () => {
    const many = Array.from(
      { length: 25 },
      (_, i) => `<a class="result__a" href="https://e.example/${i}">r${i}</a>`,
    ).join('');
    const server = await startLoopback({
      '/search?q=many': { headers: { 'content-type': 'text/html' }, body: many },
    });
    servers.push(server);
    const { run } = tool(`${server.url}/search?q=`, { maxResults: 50 });
    const result = (await run({ query: 'many' })) as { resultCount: number };
    expect(result.resultCount).toBe(20);
  });

  it('unwraps DuckDuckGo redirect links to the target URL web_fetch can fetch', async () => {
    // The live endpoint's result hrefs are protocol-relative redirects with
    // the target URL-encoded in `uddg`; ads go through /y.js and are dropped.
    const target = 'https://www.cityofsanger.com/DocumentCenter/View/123/Zoning?x=1&y=2';
    const page = `<html><body>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&amp;rut=abc">Zoning</a>
      <a class="result__snippet">Sanger zoning map.</a>
      <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=x.example&amp;u3=zz">Ad</a>
      <a class="result__a" href="//county.example/gis">GIS</a>
      <a class="result__a" href="/l/?uddg=${encodeURIComponent('http://plain.example/a b')}">Relative</a>
      <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('javascript:alert(1)')}">Bad</a>
    </body></html>`;
    const server = await startLoopback({
      '/search?q=sanger': { headers: { 'content-type': 'text/html' }, body: page },
    });
    servers.push(server);
    const { run } = tool(`${server.url}/search?q=`);
    const result = (await run({ query: 'sanger' })) as {
      outcome: string;
      results: { title: string; url: string; snippet: string }[];
    };
    expect(result.outcome).toBe('searched');
    expect(result.results).toEqual([
      { title: 'Zoning', url: target, snippet: 'Sanger zoning map.' },
      { title: 'GIS', url: 'http://county.example/gis', snippet: '' },
      { title: 'Relative', url: 'http://plain.example/a%20b', snippet: '' },
    ]);
  });

  it('resolves result links against the results page', () => {
    const page = 'https://html.duckduckgo.com/html/?q=x';
    expect(resultTarget('//example.com/a', page)).toBe('https://example.com/a');
    expect(
      resultTarget(
        `//duckduckgo.com/l/?uddg=${encodeURIComponent('https://e.example/p?q=1')}`,
        page,
      ),
    ).toBe('https://e.example/p?q=1');
    expect(resultTarget('https://duckduckgo.com/y.js?ad=1', page)).toBeNull();
    expect(resultTarget('//duckduckgo.com/l/?nouddg=1', page)).toBeNull();
    expect(resultTarget('mailto:a@b.example', page)).toBeNull();
    expect(resultTarget('', page)).toBeNull();
  });

  it('reports a bot-challenge page as search-blocked, not as zero results, and records it', async () => {
    const challenge = `<html><body><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div>
      <form id="challenge-form" action="//duckduckgo.com/anomaly.js?sv=html"></form></body></html>`;
    const server = await startLoopback({
      '/search?q=blocked': { headers: { 'content-type': 'text/html' }, body: challenge },
    });
    servers.push(server);
    const refusals: unknown[] = [];
    const captured: GuardedCapture[] = [];
    const impl = makeWebSearchTool({
      capture: (capture) => {
        captured.push(capture);
      },
      refusals: (refusal) => {
        refusals.push(refusal);
      },
      endpointPrefix: `${server.url}/search?q=`,
      allowLoopback: true,
    });
    const result = (await impl.execute!({ query: 'blocked' })) as {
      outcome: string;
      reason: string;
    };
    expect(result).toMatchObject({ outcome: 'refused', reason: 'search-blocked' });
    expect(refusals).toEqual([
      expect.objectContaining({ tool: 'web-search', reason: 'search-blocked' }),
    ]);
    // The page itself is still saved, for audit.
    expect(captured).toHaveLength(1);
  });

  it('reports an empty results page as parse-failed', async () => {
    const server = await startLoopback({
      '/search?q=empty': { headers: { 'content-type': 'text/html' }, body: '  \n' },
    });
    servers.push(server);
    const { run } = tool(`${server.url}/search?q=`);
    expect(await run({ query: 'empty' })).toMatchObject({
      outcome: 'refused',
      reason: 'parse-failed',
    });
  });
});
