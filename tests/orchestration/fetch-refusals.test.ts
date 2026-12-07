/**
 * PB-076: the refusal recorder — what the tools hand it is written through
 * to research/refused-fetches.json, stamped with the launch in flight, and
 * readable back per launch. Waiting-on-document classification and which
 * fields a record leaves waiting.
 */
import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  FetchRefusalRecorder,
  readRefusedFetches,
} from '../../src/orchestration/fetch-refusals.js';
import {
  REFUSED_FETCHES_PATH,
  refusalWaitsOnDocument,
  waitingOnDocumentFields,
} from '../../src/schemas/refused-fetch.js';
import { tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('pb076ref-');
const now = () => new Date('2026-11-21T12:00:00.000Z');

describe('PB-076: the refusal recorder', () => {
  it('writes each refusal through with the launch it belonged to, and reads back per launch', () => {
    const ws = roots.newRoot();
    const recorder = new FetchRefusalRecorder(ws, 'task-1', now);
    expect(existsSync(join(ws, REFUSED_FETCHES_PATH))).toBe(false);
    expect(recorder.readAll()).toEqual([]);

    // No launch in flight: the refusal still records, unstamped.
    recorder.record({
      tool: 'web-search',
      url: 'http://example.com/search?q=x',
      reason: 'network-error',
      detail: 'example.com',
    });
    recorder.beginLaunch({
      fieldId: 'land_use.base_zoning_name',
      attempt: 1,
      role: 'zoning-scout',
      executionId: 'lead:land_use.base_zoning_name:attempt-1',
    });
    recorder.record({
      tool: 'web-fetch',
      url: 'http://example.com/ordinance.pdf',
      reason: 'http-error',
      status: 403,
      detail: 'HTTP 403',
    });
    recorder.record({
      tool: 'web-fetch',
      url: 'http://example.com/ordinance.pdf',
      reason: 'http-error',
      status: 403,
      detail: 'HTTP 403',
    });
    recorder.endLaunch();

    const record = readRefusedFetches(ws, 'task-1');
    expect(record.entries).toHaveLength(3);
    expect(record.entries[1]).toMatchObject({
      tool: 'web-fetch',
      url: 'http://example.com/ordinance.pdf',
      reason: 'http-error',
      status: 403,
      fieldId: 'land_use.base_zoning_name',
      attempt: 1,
      role: 'zoning-scout',
      executionId: 'lead:land_use.base_zoning_name:attempt-1',
    });
    // The same URL twice is two facts (a retry's refusal, or one shared
    // timestamp), never a schema violation.
    const first = record.entries[1]!;
    const second = record.entries[2]!;
    expect(second.at).toBe(first.at);

    // Per launch, and only that launch.
    expect(recorder.forLaunch('land_use.base_zoning_name', 1)).toHaveLength(2);
    expect(recorder.forLaunch('land_use.base_zoning_name', 2)).toEqual([]);
    expect(recorder.forLaunch('parcel.apn', 1)).toEqual([]);

    // The record belongs to one task.
    expect(first.url).toBe('http://example.com/ordinance.pdf');
    expect(first.status).toBe(403);
    expect(second.at).toBe(first.at);
    expect(() => readRefusedFetches(ws, 'task-2')).toThrow(/belongs to task/);
  });

  it('marks waiting exactly the refusals where the source refused the download', () => {
    // 403/401/429 and other 4xx/5xx access refusals wait; a 404 is an
    // honest not-found; availability and rule failures do not wait.
    expect(refusalWaitsOnDocument('http-error', 403, 'web-fetch')).toBe(true);
    expect(refusalWaitsOnDocument('http-error', 401, 'web-fetch')).toBe(true);
    expect(refusalWaitsOnDocument('http-error', 429, 'web-fetch')).toBe(true);
    expect(refusalWaitsOnDocument('http-error', 500, 'web-fetch')).toBe(true);
    expect(refusalWaitsOnDocument('http-error', 404, 'web-fetch')).toBe(false);
    expect(refusalWaitsOnDocument('http-error', undefined, 'web-fetch')).toBe(false);
    expect(refusalWaitsOnDocument('disallowed-content-type', undefined, 'web-fetch')).toBe(true);
    expect(refusalWaitsOnDocument('too-large', undefined, 'web-fetch')).toBe(true);
    expect(refusalWaitsOnDocument('timeout', undefined, 'web-fetch')).toBe(false);
    expect(refusalWaitsOnDocument('dns-failure', undefined, 'web-fetch')).toBe(false);
    expect(refusalWaitsOnDocument('private-address', undefined, 'web-fetch')).toBe(false);
    expect(refusalWaitsOnDocument('disallowed-scheme', undefined, 'web-fetch')).toBe(false);
    expect(refusalWaitsOnDocument('too-many-redirects', undefined, 'web-fetch')).toBe(false);
    // A refused search never waits on a document: the search provider's
    // 403/429 or challenge says nothing about any source.
    expect(refusalWaitsOnDocument('http-error', 403, 'web-search')).toBe(false);
    expect(refusalWaitsOnDocument('http-error', 429, 'web-search')).toBe(false);
    expect(refusalWaitsOnDocument('too-large', undefined, 'web-search')).toBe(false);
    expect(refusalWaitsOnDocument('search-blocked', undefined, 'web-search')).toBe(false);

    const entries = [
      {
        tool: 'web-fetch',
        url: 'http://example.com/a',
        reason: 'http-error',
        status: 403,
        detail: 'HTTP 403',
        at: '2026-11-21T12:00:00.000Z',
        fieldId: 'land_use.base_zoning_name',
        attempt: 1,
      },
      {
        tool: 'web-fetch',
        url: 'http://example.com/a',
        reason: 'http-error',
        status: 403,
        detail: 'HTTP 403',
        at: '2026-11-21T12:00:00.001Z',
        fieldId: 'land_use.base_zoning_name',
        attempt: 2,
      },
      {
        tool: 'web-fetch',
        url: 'http://example.com/b',
        reason: 'timeout',
        detail: 'no response',
        at: '2026-11-21T12:00:00.002Z',
        fieldId: 'land_use.base_zoning_name',
        attempt: 2,
      },
      {
        tool: 'web-fetch',
        url: 'http://example.com/c',
        reason: 'disallowed-content-type',
        detail: 'text/html-blocked',
        at: '2026-11-21T12:00:00.003Z',
        fieldId: 'parcel.apn',
        attempt: 1,
      },
      {
        tool: 'web-search',
        url: 'https://html.duckduckgo.com/html/?q=zoning',
        reason: 'http-error',
        status: 403,
        detail: 'HTTP 403',
        at: '2026-11-21T12:00:00.003Z',
        fieldId: 'parcel.lot_area',
        attempt: 1,
      },
      {
        tool: 'web-fetch',
        url: 'http://example.com/d',
        reason: 'network-error',
        detail: 'down',
        at: '2026-11-21T12:00:00.004Z',
      },
    ] as const;
    const waiting = waitingOnDocumentFields([...entries]);
    expect(waiting).toEqual([
      { fieldId: 'land_use.base_zoning_name', urls: ['http://example.com/a'] },
      { fieldId: 'parcel.apn', urls: ['http://example.com/c'] },
    ]);
  });
});
