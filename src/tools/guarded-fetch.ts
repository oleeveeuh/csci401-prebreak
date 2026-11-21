/**
 * The network guard under PB-063's research tools (web_fetch, web_search).
 *
 * One place enforces every outbound rule, for every hop of every request:
 * only http(s), only public addresses (DNS resolves to a global IP; loopback
 * only when a test opts in), no URL credentials, manual redirects re-checked
 * hop by hop (never more than maxRedirects, never an https→http downgrade),
 * a closed content-type allowlist (PDF comes back as bytes, not text), and a
 * hard byte limit an oversized reply cannot pass (a partial read is refused,
 * never truncated). It hands the captured bytes to the injected sink BEFORE
 * the caller returns anything, so a tool never returns content that was not
 * captured for PB-064's source capture.
 *
 * No engine code may fetch a URL except through this module.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** Why a guarded request was refused. The list is closed: every reason is
 * safe to show to a model and safe to record. */
export const GUARD_REFUSAL_REASONS = [
  'disallowed-scheme',
  'disallowed-url',
  'private-address',
  'dns-failure',
  'too-many-redirects',
  'redirect-downgrade',
  'disallowed-content-type',
  'too-large',
  'http-error',
  'timeout',
  'network-error',
] as const;
export type GuardRefusalReason = (typeof GUARD_REFUSAL_REASONS)[number];

/** The bytes and request facts of one completed guarded response. */
export interface GuardedCapture {
  kind: 'web-fetch' | 'web-search';
  requestedUrl: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  byteLength: number;
  bytes: Uint8Array;
  fetchedAt: string;
}

/** Where fetched bytes go before any content is returned. PB-064 implements
 * persistence; tests capture in memory. A failing sink fails the request. */
export type CaptureSink = (capture: GuardedCapture) => void | Promise<void>;

export interface GuardedFetchOptions {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects: number;
  /** Tests only: allow http(s) to the loopback addresses (127.0.0.1, ::1). */
  allowLoopback: boolean;
  capture: CaptureSink;
  fetchImpl?: typeof globalThis.fetch;
}

/** The content types a research tool may hand over. PDF is bytes-only. */
const ALLOWED_CONTENT_TYPES: readonly { prefix: string; text: boolean }[] = [
  { prefix: 'text/', text: true },
  { prefix: 'application/json', text: true },
  { prefix: 'application/xml', text: true },
  { prefix: 'application/xhtml+xml', text: true },
  { prefix: 'application/pdf', text: false },
];

const isAllowedContentType = (contentType: string): { text: boolean } | undefined =>
  ALLOWED_CONTENT_TYPES.find((entry) => contentType.toLowerCase().startsWith(entry.prefix));

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** True only for a global (routable) IP address; everything private,
 * reserved, link-local, or IPv4-mapped-private is refused. */
export function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) {
    const parts = address.split('.').map((part) => Number(part));
    if (parts.length !== 4) return false;
    const [a, b] = [parts[0]!, parts[1]!];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b! >= 64 && b! <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b! >= 16 && b! <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51) ||
      (a === 203 && b === 0) ||
      a >= 224
    )
      return false;
    return true;
  }
  if (kind === 6) {
    const lower = address.toLowerCase();
    // Unwrap IPv4-mapped addresses and judge the embedded IPv4.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped !== null) return isPublicAddress(mapped[1]!);
    if (
      lower === '::' ||
      lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb') ||
      lower.startsWith('ff') ||
      lower.startsWith('2001:db8:')
    )
      return false;
    return true;
  }
  return false;
}

/** One guarded hop's verdict, or the refusal. */
type Hop = { ok: true; url: URL } | { ok: false; reason: GuardRefusalReason; detail: string };

async function checkHop(rawUrl: string, options: GuardedFetchOptions): Promise<Hop> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'disallowed-url', detail: 'the URL does not parse' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'disallowed-scheme', detail: url.protocol };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'disallowed-url', detail: 'the URL carries credentials' };
  }
  const hostname = url.hostname.toLowerCase();
  if (options.allowLoopback && LOOPBACK_HOSTS.has(hostname)) {
    return { ok: true, url };
  }
  // URL brackets around IPv6 literals are not part of the address.
  const address =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  // Literal IPs are judged directly; hostnames resolve, and EVERY resolved
  // address must be public (a host on any private net is refused).
  if (isIP(address) !== 0) {
    return isPublicAddress(address)
      ? { ok: true, url }
      : { ok: false, reason: 'private-address', detail: address };
  }
  let resolved: { address: string }[];
  try {
    resolved = await lookup(address, { all: true, verbatim: true });
  } catch {
    return { ok: false, reason: 'dns-failure', detail: address };
  }
  if (resolved.length === 0) {
    return { ok: false, reason: 'dns-failure', detail: hostname };
  }
  const firstPrivate = resolved.find((entry) => !isPublicAddress(entry.address));
  if (firstPrivate !== undefined) {
    return {
      ok: false,
      reason: 'private-address',
      detail: `${hostname} resolves to ${firstPrivate.address}`,
    };
  }
  return { ok: true, url };
}

export type GuardedResponse =
  | {
      outcome: 'fetched';
      requestedUrl: string;
      finalUrl: string;
      status: number;
      contentType: string | null;
      byteLength: number;
      bytes: Uint8Array;
      fetchedAt: string;
      text: string | null;
    }
  | { outcome: 'refused'; reason: GuardRefusalReason; detail: string };

/** Fetch one URL under every guard, capture the bytes, and return the result. */
export async function guardedFetch(
  kind: GuardedCapture['kind'],
  rawUrl: string,
  options: GuardedFetchOptions,
): Promise<GuardedResponse> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const requestedUrl = rawUrl;
  let currentUrl: URL;
  const firstHop = await checkHop(requestedUrl, options);
  if (!firstHop.ok) return { outcome: 'refused', reason: firstHop.reason, detail: firstHop.detail };
  currentUrl = firstHop.url;
  let response: Response;
  for (let redirects = 0; ; redirects += 1) {
    if (redirects > options.maxRedirects) {
      return {
        outcome: 'refused',
        reason: 'too-many-redirects',
        detail: `more than ${options.maxRedirects} redirects`,
      };
    }
    try {
      response = await fetchImpl(currentUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs),
        headers: {
          accept:
            'text/*, application/json, application/xhtml+xml, application/xml, application/pdf',
        },
      });
    } catch (cause) {
      const timedOut = cause instanceof Error && cause.name === 'TimeoutError';
      return {
        outcome: 'refused',
        reason: timedOut ? 'timeout' : 'network-error',
        detail: timedOut ? `no response within ${options.timeoutMs} ms` : currentUrl.hostname,
      };
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null) {
        return {
          outcome: 'refused',
          reason: 'http-error',
          detail: `HTTP ${response.status} without a Location header`,
        };
      }
      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch {
        return {
          outcome: 'refused',
          reason: 'disallowed-url',
          detail: 'redirect Location does not parse',
        };
      }
      if (currentUrl.protocol === 'https:' && next.protocol === 'http:') {
        return {
          outcome: 'refused',
          reason: 'redirect-downgrade',
          detail: 'an https URL redirected to http',
        };
      }
      const nextHop = await checkHop(next.toString(), options);
      if (!nextHop.ok) {
        return {
          outcome: 'refused',
          reason: nextHop.reason,
          detail: `redirect target: ${nextHop.detail}`,
        };
      }
      currentUrl = nextHop.url;
      continue;
    }
    break;
  }
  if (response.status < 200 || response.status >= 300) {
    return {
      outcome: 'refused',
      reason: 'http-error',
      detail: `HTTP ${response.status}`,
    };
  }
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim() ?? null;
  if (contentType === null || isAllowedContentType(contentType) === undefined) {
    return {
      outcome: 'refused',
      reason: 'disallowed-content-type',
      detail: contentType ?? 'no Content-Type header',
    };
  }
  const declaredLength = Number(response.headers.get('content-length') ?? '0');
  if (declaredLength > options.maxBytes) {
    return {
      outcome: 'refused',
      reason: 'too-large',
      detail: `Content-Length ${declaredLength} exceeds the ${options.maxBytes}-byte limit`,
    };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const body = response.body;
  if (body === null) {
    return { outcome: 'refused', reason: 'network-error', detail: 'no response body' };
  }
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > options.maxBytes) {
      await reader.cancel();
      return {
        outcome: 'refused',
        reason: 'too-large',
        detail: `the reply exceeded the ${options.maxBytes}-byte limit`,
      };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const textable = isAllowedContentType(contentType)!.text;
  const fetchedAt = new Date().toISOString();
  // Capture before anything is returned: the sink's failure fails the whole
  // request, so no content ever reaches a model unsaved (PB-063, PB-064 seam).
  await options.capture({
    kind,
    requestedUrl,
    finalUrl: currentUrl.toString(),
    status: response.status,
    contentType,
    byteLength: total,
    bytes,
    fetchedAt,
  });
  return {
    outcome: 'fetched',
    requestedUrl,
    finalUrl: currentUrl.toString(),
    status: response.status,
    contentType,
    byteLength: total,
    bytes,
    fetchedAt,
    text: textable ? new TextDecoder('utf-8', { fatal: false }).decode(bytes) : null,
  };
}
