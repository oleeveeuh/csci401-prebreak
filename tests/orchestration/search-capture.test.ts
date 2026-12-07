/**
 * Search results pages are saved apart from citable sources: they do not
 * spend the per-task source cap (which bounds extraction), they have their
 * own cap, and a cap that is hit fails the tool call with a reason the model
 * is shown. Temp directories only.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  captureSink,
  readCapturedManifest,
  readCapturedSearchManifest,
} from '../../src/orchestration/source-capture.js';
import { CAPTURED_SEARCH_MANIFEST_PATH } from '../../src/schemas/source-capture.js';
import { ModelFacingToolError } from '../../src/harness/types.js';
import type { GuardedCapture } from '../../src/tools/guarded-fetch.js';
import { tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('search-capture-');

const capture = (kind: GuardedCapture['kind'], body: string): GuardedCapture => ({
  kind,
  requestedUrl: `https://example.com/${kind}?q=${encodeURIComponent(body)}`,
  finalUrl: `https://example.com/${kind}?q=${encodeURIComponent(body)}`,
  status: 200,
  contentType: 'text/html',
  byteLength: body.length,
  bytes: new TextEncoder().encode(body),
  fetchedAt: '2026-12-01T12:00:00.000Z',
});

describe('search pages do not consume the source capture cap', () => {
  it('saves search pages apart, so the citable-source cap is left for fetched pages', async () => {
    const ws = roots.newRoot();
    const sink = captureSink(ws, 'task-1', {}, { limits: { maxSources: 1 } });
    // Three searches before the one fetch the cap allows.
    for (const query of ['a', 'b', 'c']) {
      const receipt = await sink(capture('web-search', `<html>results ${query}</html>`));
      expect(receipt.storedPath).toMatch(/^research\/captured-search\/[a-f0-9]{64}\.html$/);
      expect(receipt.cite).toBeUndefined();
      expect(existsSync(join(ws, receipt.storedPath))).toBe(true);
    }
    const fetched = await sink(capture('web-fetch', '<html>the ordinance</html>'));
    expect(fetched.storedPath).toMatch(/^research\/captured\//);
    expect(fetched.cite).toBeDefined();

    // Only the fetched page is a citable, extracted source.
    expect(readCapturedManifest(ws, 'task-1').entries).toHaveLength(1);
    const searches = readCapturedSearchManifest(ws, 'task-1');
    expect(searches.entries).toHaveLength(3);
    expect(JSON.parse(readFileSync(join(ws, CAPTURED_SEARCH_MANIFEST_PATH), 'utf8'))).toEqual(
      searches,
    );
    // The same results page again is stored once.
    await sink(capture('web-search', '<html>results a</html>'));
    expect(readCapturedSearchManifest(ws, 'task-1').entries).toHaveLength(3);
  });

  it('fails a capture over a cap with a model-facing reason', async () => {
    const ws = roots.newRoot();
    const sink = captureSink(ws, 'task-1', {}, { limits: { maxSources: 1, maxSearchPages: 1 } });
    await sink(capture('web-fetch', 'first'));
    const overSources = sink(capture('web-fetch', 'second'));
    await expect(overSources).rejects.toBeInstanceOf(ModelFacingToolError);
    await expect(overSources).rejects.toThrow(/per-task limit of 1 sources.*do not retry/);

    await sink(capture('web-search', 'search one'));
    const overSearches = sink(capture('web-search', 'search two'));
    await expect(overSearches).rejects.toBeInstanceOf(ModelFacingToolError);
    await expect(overSearches).rejects.toThrow(/per-task limit of 1 search pages/);
  });

  it('keeps any other capture failure a plain error, not shown to the model', async () => {
    const ws = roots.newRoot();
    const sink = captureSink(ws, 'task-1');
    const unextractable = { ...capture('web-fetch', 'x'), contentType: 'image/png' };
    const failure = await sink(unextractable).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(ModelFacingToolError);
  });
});
