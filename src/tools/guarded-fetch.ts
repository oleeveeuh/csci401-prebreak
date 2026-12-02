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

/**
 * What a persisting sink saved, handed back so a tool can tell the model how
 * to cite and re-read the saved copy (PB-069). `cite` is model-facing data
 * the sink builds (the citation token and the source record a packet
 * embeds); the guard only carries it through.
 */
export interface CaptureReceipt {
  /** Workspace-relative path of the saved bytes. */
  storedPath: string;
  documentId: string;
  sha256: string;
  cite?: Record<string, unknown>;
}

/** Where fetched bytes go before any content is returned. PB-064 implements
 * persistence; tests capture in memory. A failing sink fails the request.
 * A sink may return a receipt for what it saved (PB-069). */
export type CaptureSink = (
  capture: GuardedCapture,
) => void | CaptureReceipt | Promise<void | CaptureReceipt>;

/** Where a refused request is recorded before the refusal is returned to
 * the model (PB-076). A failing sink fails the request, like a failing
 * capture sink: the refusal is the run's evidence, never dropped silently. */
export type RefusalSink = (refusal: {
  tool: GuardedCapture['kind'];
  url: string;
  reason: GuardRefusalReason;
  status?: number;
  detail: string;
}) => void;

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
    const groups = expandIPv6(address);
    if (groups === null) return false;
    // IPv4-mapped (::ffff:a.b.c.d — URL normalization writes the tail in
    // hex, e.g. [::ffff:127.0.0.1] becomes ::ffff:7f00:1) and the
    // deprecated IPv4-compatible form carry an embedded IPv4: judge THAT.
    if (groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
      const [high, low] = [groups[6]!, groups[7]!];
      return isPublicAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 0
    )
      return false; // '::' unspecified
    const first = groups[0]!;
    if (
      (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
      (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
      (first & 0xff00) === 0xff00 || // multicast ff00::/8
      (first === 0x2001 && groups[1] === 0x0db8) // documentation
    )
      return false;
    return true;
  }
  return false;
}

/** Expand an IPv6 literal to its eight 16-bit groups, handling `::` and a
 * trailing embedded IPv4; null when the literal does not parse. */
function expandIPv6(address: string): number[] | null {
  // A trailing dotted quad is an embedded IPv4: fold it into two groups.
  let text = address.toLowerCase();
  const tail = /^(\d+\.\d+\.\d+\.\d+)$/.exec(text.split(':').pop() ?? '');
  if (tail !== null) {
    const octets = tail[1]!.split('.').map(Number);
    const head = text.slice(0, text.length - tail[1]!.length);
    text = `${head}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] === '' ? [] : halves[0]!.split(':');
  const right = halves.length === 2 ? (halves[1] === '' ? [] : halves[1]!.split(':')) : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const parsed = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  if (parsed.some((group) => !Number.isFinite(group))) return null;
  return parsed;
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
      /** The sink's receipt, when it returned one (PB-069). */
      captured: CaptureReceipt | null;
    }
  | {
      outcome: 'refused';
      reason: GuardRefusalReason;
      detail: string;
      /** The HTTP status behind an `http-error` refusal, when there was
       * one (PB-076: the run records it). */
      status?: number;
    };

/** A refusal with its detail bounded: the tools' output schemas cap detail
 * at 512 characters, and a crafted header or URL must not turn a graceful
 * refusal into a thrown validation error (PB-063 review). */
const refused = (reason: GuardRefusalReason, detail: string, status?: number): GuardedResponse => ({
  outcome: 'refused',
  reason,
  detail: detail.slice(0, 512),
  ...(status !== undefined ? { status } : {}),
});

/** Release an unread response body so keep-alive sockets are not pinned. */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Already consumed or errored; nothing to release.
  }
}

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
  if (!firstHop.ok) return refused(firstHop.reason, firstHop.detail);
  currentUrl = firstHop.url;
  let response: Response;
  for (let redirects = 0; ; redirects += 1) {
    if (redirects > options.maxRedirects) {
      return refused('too-many-redirects', `more than ${options.maxRedirects} redirects`);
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
      return timedOut
        ? refused('timeout', `no response within ${options.timeoutMs} ms`)
        : refused('network-error', currentUrl.hostname);
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null) {
        await discardBody(response);
        return refused(
          'http-error',
          `HTTP ${response.status} without a Location header`,
          response.status,
        );
      }
      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch {
        await discardBody(response);
        return refused('disallowed-url', 'redirect Location does not parse');
      }
      if (currentUrl.protocol === 'https:' && next.protocol === 'http:') {
        await discardBody(response);
        return refused('redirect-downgrade', 'an https URL redirected to http');
      }
      const nextHop = await checkHop(next.toString(), options);
      if (!nextHop.ok) {
        await discardBody(response);
        return refused(nextHop.reason, `redirect target: ${nextHop.detail}`);
      }
      await discardBody(response);
      currentUrl = nextHop.url;
      continue;
    }
    break;
  }
  if (response.status < 200 || response.status >= 300) {
    await discardBody(response);
    return refused('http-error', `HTTP ${response.status}`, response.status);
  }
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim() ?? null;
  if (contentType === null || isAllowedContentType(contentType) === undefined) {
    await discardBody(response);
    return refused('disallowed-content-type', contentType ?? 'no Content-Type header');
  }
  const declaredLength = Number(response.headers.get('content-length') ?? '0');
  if (declaredLength > options.maxBytes) {
    await discardBody(response);
    return refused(
      'too-large',
      `Content-Length ${declaredLength} exceeds the ${options.maxBytes}-byte limit`,
    );
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const body = response.body;
  if (body === null) {
    return refused('network-error', 'no response body');
  }
  // A mid-body failure (socket reset, abort while streaming) is a refusal
  // like any other: nothing is captured and nothing is returned.
  const reader = body.getReader();
  for (;;) {
    let done: boolean;
    let value: Uint8Array | undefined;
    try {
      ({ done, value } = await reader.read());
    } catch (cause) {
      const timedOut =
        cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError');
      return timedOut
        ? refused('timeout', `the body did not finish within ${options.timeoutMs} ms`)
        : refused('network-error', 'the connection failed while reading the body');
    }
    if (done || value === undefined) break;
    total += value.byteLength;
    if (total > options.maxBytes) {
      await discardBody(response);
      return refused('too-large', `the reply exceeded the ${options.maxBytes}-byte limit`);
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
  const receipt = await options.capture({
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
    captured: receipt ?? null,
  };
}
