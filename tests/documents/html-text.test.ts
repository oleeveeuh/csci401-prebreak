/**
 * HTML pages are read as their readable text, by one rule shared by
 * web_fetch, read, and extraction, so a line the model sees is the line
 * verification checks. Loopback server and temp directories only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { htmlToText, looksLikeHtml, readableText } from '../../src/documents/html-text.js';
import { extractDocument } from '../../src/documents/extraction.js';
import { buildDocumentManifestFromRequest } from '../../src/orchestration/document-manifest.js';
import { artifactHash } from '../../src/orchestration/task-artifacts.js';
import { sponsorContractPath } from '../../src/schemas/field-catalog.js';
import { makeWebFetchTool } from '../../src/tools/web-fetch.js';
import { makeReadWorkspaceTool } from '../../src/tools/read-workspace.js';
import type { GuardedCapture } from '../../src/tools/guarded-fetch.js';
import { startLoopback, type LoopbackServer } from '../helpers/loopback-server.js';

const servers: LoopbackServer[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const PAGE = [
  '<!DOCTYPE html>',
  '<html lang="en"><head><title>City Code</title>',
  '<style>body { color: red; }</style>',
  '<script>var x = "<p>not text</p>";</script>',
  '<meta charset="utf-8"></head>',
  '<body><!-- nav comment --><nav><ul><li>Home</li><li>Code</li></ul></nav>',
  '<h1>Section 17.20.040   Setbacks</h1>',
  '<p>Front   yard:\n  <b>20&nbsp;feet</b> &amp; side &lt;5&gt; &#8211; rear &#x2014; 15 ft.</p>',
  '<table><tr><th>Zone</th><th>Lot</th></tr><tr><td>R-1</td><td>5,000 sq&nbsp;ft</td></tr></table>',
  '<p>Line one<br>Line two</p>',
  '<pre>  keep\n  lines</pre>',
  '<noscript>enable JS</noscript><svg><text>icon</text></svg>',
  '<a href="/x?a=1&amp;b=2" title="a > b">Link</a> &unknown; text',
  '</body></html>',
].join('\n');

const EXPECTED = [
  'Home',
  'Code',
  'Section 17.20.040 Setbacks',
  'Front yard: 20 feet & side <5> – rear — 15 ft.',
  'Zone Lot',
  'R-1 5,000 sq ft',
  'Line one',
  'Line two',
  'keep',
  'lines',
  'Link &unknown; text',
].join('\n');

describe('HTML to readable text', () => {
  it('drops head, scripts, styles, comments; breaks blocks; decodes entities', () => {
    expect(htmlToText(PAGE)).toBe(EXPECTED);
  });

  it('is deterministic and leaves non-HTML text unchanged', () => {
    expect(htmlToText(PAGE)).toBe(htmlToText(PAGE));
    const markdown = 'Notes\n\n<html> is mentioned here\n';
    expect(looksLikeHtml(markdown)).toBe(false);
    expect(readableText(markdown)).toEqual({ text: markdown, html: false });
    expect(readableText('{"a":"<html>"}').html).toBe(false);
  });

  it('recognizes HTML after a BOM, whitespace, comments, or an XML prolog', () => {
    expect(looksLikeHtml('﻿\n  <!-- x --><!DOCTYPE html><p>a')).toBe(true);
    expect(looksLikeHtml('<?xml version="1.0"?>\n<html xmlns="x"><body>a')).toBe(true);
    expect(looksLikeHtml('<body>a</body>')).toBe(true);
    expect(looksLikeHtml('<div>fragment</div>')).toBe(false);
  });

  it('drops an unterminated script and a head whose end tag is omitted', () => {
    expect(htmlToText('<html><head><title>t</title><body><p>kept</p>')).toBe('kept');
    expect(htmlToText('<html><body><p>kept</p><script>var a = 1;')).toBe('kept');
  });

  it('decodes invalid numeric references to U+FFFD and keeps markup-looking text', () => {
    expect(htmlToText('<html><body>&#0; &#xD800; &#x110000; &#65;</body>')).toBe('� � � A');
    // An escaped tag in text stays text and is not re-parsed as markup.
    expect(htmlToText('<html><body>&lt;script&gt;x&lt;/script&gt;</body>')).toBe(
      '<script>x</script>',
    );
  });
});

function bundleWith(name: string, bytes: Uint8Array | string) {
  const bundle = mkdtempSync(join(tmpdir(), 'prebreak-html-'));
  roots.push(bundle);
  writeFileSync(join(bundle, name), bytes);
  const request = JSON.parse(readFileSync(sponsorContractPath('input.example.json'), 'utf8'));
  request.documents = [{ id: 'html-page', name, path: name }];
  const manifest = buildDocumentManifestFromRequest(request, bundle);
  if (!manifest.ok) throw new Error(JSON.stringify(manifest));
  return { bundle, entry: manifest.manifest.entries[0]! };
}

/** `<n>\t<text>` window lines as [n, text] pairs. */
const numbered = (window: string): [number, string][] =>
  window.split('\n').map((row) => {
    const tab = row.indexOf('\t');
    return [Number(row.slice(0, tab)), row.slice(tab + 1)];
  });

describe('one rule for what the model reads and what verification checks', () => {
  it('web_fetch, read, and extraction number the same readable lines', async () => {
    const server = await startLoopback({
      '/code': { headers: { 'content-type': 'text/html; charset=utf-8' }, body: PAGE },
    });
    servers.push(server);
    const captured: GuardedCapture[] = [];
    const fetchTool = makeWebFetchTool({
      capture: (capture) => {
        captured.push(capture);
      },
      allowLoopback: true,
    });
    const fetched = (await fetchTool.execute!({ url: `${server.url}/code` })) as { text: string };
    const shown = numbered(fetched.text);
    expect(shown.map(([, text]) => text).join('\n')).toBe(EXPECTED);
    expect(fetched.text).not.toMatch(/<script|<style|<head|City Code|not text/);

    // The captured bytes are the raw page, unchanged (hashes bind them).
    const bytes = captured[0]!.bytes;
    expect(new TextDecoder().decode(bytes)).toBe(PAGE);

    const { bundle, entry } = bundleWith('page.txt', bytes);
    const extracted = await extractDocument(entry, bundle);
    expect(extracted.status).toBe('success');
    expect(extracted.observedSha256).toBe(artifactHash(Buffer.from(bytes)));
    expect(extracted.method).toMatchObject({ name: 'html-text', version: '1:utf-8' });
    const segments = extracted.segments.map((s) => [s.line, s.text]);
    expect(segments).toEqual(shown);

    const workspace = mkdtempSync(join(tmpdir(), 'prebreak-html-ws-'));
    roots.push(workspace);
    mkdirSync(join(workspace, 'research'), { recursive: true });
    writeFileSync(join(workspace, 'research', 'page.html'), bytes);
    const read = (await makeReadWorkspaceTool(workspace).execute!({
      path: 'research/page.html',
      find: 'R-1',
    })) as { text: string; window: { matchLines: number[] } };
    const [matchLine] = read.window.matchLines;
    expect(segments.find(([line]) => line === matchLine)?.[1]).toBe('R-1 5,000 sq ft');
    expect(numbered(read.text)).toEqual(
      shown.filter(([line]) => line >= read.window.matchLines[0]! - 2),
    );
  });

  it('a legacy-encoded HTML page records its encoding with the html-text method', async () => {
    const latin = Uint8Array.from(
      [...'<html><body><p>Zone résidentielle</p></body></html>'].map((c) => c.charCodeAt(0)),
    );
    const { bundle, entry } = bundleWith('legacy.txt', latin);
    const extracted = await extractDocument(entry, bundle);
    expect(extracted.method).toMatchObject({ name: 'html-text', version: '1:windows-1252' });
    expect(extracted.segments.map((s) => s.text)).toEqual(['Zone résidentielle']);
  });
});
