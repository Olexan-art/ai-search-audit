// Every request the audit makes goes through here: the Vectorscope's URL guard on every hop,
// redirects followed by hand (so the chain can be reported), a timeout and a byte ceiling.
// The audit fetches only the page, its robots.txt, sitemap, llms.txt, its hreflang alternates
// and, for the link check, up to LINK_CHECK_CAP links; each of those callers names its own caps.

import { judgePublicUrl } from "../vendor/vectorscope/guards.mjs";
import { CRAWLER_UA, FETCH_TIMEOUT_MS, MAX_HTML_BYTES, MAX_REDIRECTS } from "../vendor/vectorscope/fetchPage.mjs";

export { CRAWLER_UA, FETCH_TIMEOUT_MS, MAX_HTML_BYTES, MAX_REDIRECTS };

/**
 * One guarded request. Returns
 *   { ok: true, url, chain, status, headers, text }  a final non-redirect answer (any status)
 *   { ok: false, reason, url, chain, status? }       guard refusal, network failure, too many hops, too large
 * `chain` lists every hop: [{ url, status }]; the last entry is the final answer.
 * `body: false` skips reading the body (HEAD-like use with GET); `binary: true` returns it as a
 * Buffer in `body` instead of as text.
 */
export async function guardedFetch(startUrl, opts = {}) {
  if (!cache || opts.noCache) return politeFetch(startUrl, opts);
  const key = JSON.stringify([String(startUrl), opts.method || "GET", opts.accept || "*/*", opts.body !== false, Boolean(opts.binary), opts.maxBytes || 0]);
  if (cache.map.has(key)) {
    cache.hits++;
    return cache.map.get(key);
  }
  cache.misses++;
  const pending = politeFetch(startUrl, opts);
  cache.map.set(key, pending);
  return pending;
}

// ── at most HOST_CONCURRENCY requests to one host at a time ─────────────────
// The checks around a page run side by side (2.114), so a slow site no longer costs their sum. A site
// still never sees more than this many requests from the audit at once, the most the link check
// already sent before 2.114: a burst is what trips 429s
// and rate limits, and those would change the findings.
export const HOST_CONCURRENCY = 5;
// ── and slower when the host asks (2.114) ───────────────────────────────────
// A 429, or a 503 with Retry-After, is a request to slow down. From then on the host gets one request
// at a time, nothing before its Retry-After has passed (COOL_DOWN_MS when it names none), and the refused request
// is repeated only when the host said when to come back, or when it is a page the audit cannot do
// without (retry: true). A host that asks for more than RETRY_AFTER_MAX_MS, or refuses LIMIT_STRIKES
// times running, is asked nothing more in this run: what was left is reported as not verified.
export const RETRY_AFTER_MAX_MS = 30_000;
export const COOL_DOWN_MS = 1_000;
export const LIMIT_RETRIES = 2;
export const LIMIT_STRIKES = 5;
const hosts = new Map();
const hostOf = (url) => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
};
const slotOf = (host) => {
  let slot = hosts.get(host);
  if (!slot) hosts.set(host, (slot = { busy: 0, queue: [], limit: HOST_CONCURRENCY, notBefore: 0, strikes: 0, closed: false, refusals: 0 }));
  return slot;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retry-After in milliseconds: seconds or an HTTP date; null when absent or unreadable. */
export function retryAfterMs(value, now = Date.now()) {
  const v = String(value ?? "").trim();
  if (!v) return null;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}
/** What a host asked for in this run: { limited, closed, refusals }. */
export function hostState(url) {
  const slot = hosts.get(hostOf(url));
  return { limited: Boolean(slot && slot.limit < HOST_CONCURRENCY), closed: Boolean(slot?.closed), refusals: slot?.refusals ?? 0 };
}
/** Forget what every host asked for (a new run, or a test). */
export function resetHosts() {
  for (const [host, slot] of hosts) if (!slot.busy && !slot.queue.length) hosts.delete(host);
}

/** Take a host's rate limit in; true when the request may be repeated. */
function slowDown(slot, r, attempt, retry) {
  const asked = retryAfterMs(r.headers?.retryAfter);
  if (!r.ok || !(r.status === 429 || (r.status === 503 && asked !== null))) {
    if (r.ok) slot.strikes = 0;
    return false;
  }
  slot.limit = 1;
  slot.refusals += 1;
  slot.strikes += 1;
  if ((asked ?? 0) > RETRY_AFTER_MAX_MS || slot.strikes >= LIMIT_STRIKES) slot.closed = true;
  slot.notBefore = Math.max(slot.notBefore, Date.now() + (asked ?? COOL_DOWN_MS * 2 ** attempt));
  return !slot.closed && attempt < LIMIT_RETRIES && (asked !== null || retry);
}

async function politeFetch(startUrl, opts) {
  const slot = slotOf(hostOf(startUrl));
  // A finished request hands its slot straight to the next in line, so no newcomer slips in between.
  if (slot.busy >= slot.limit) await new Promise((resolve) => slot.queue.push(resolve));
  else slot.busy++;
  try {
    for (let attempt = 0; ; attempt++) {
      if (slot.closed) return { ok: false, reason: "unreachable", limited: true, url: String(startUrl), chain: [] };
      while (slot.notBefore > Date.now()) await sleep(slot.notBefore - Date.now());
      const r = await rawFetch(startUrl, opts);
      if (!slowDown(slot, r, attempt, opts.retry)) return r;
    }
  } finally {
    slot.busy--;
    while (slot.queue.length && slot.busy < slot.limit) {
      slot.busy++;
      slot.queue.shift()();
    }
  }
}

// ── the multi-page cache ─────────────────────────────────────────────────────
// A site audit reads up to 50 pages of one site in a row, and most of what each reading asks for
// around its page is the same: robots.txt, the sitemap, llms.txt, the favicon, the navigation
// links. With the cache on, a request already answered in this run is answered again from
// memory, so the site hears it once. The page itself is never cached (each page is fetched
// fresh), and the cache lives only as long as the process.

let cache = null;
/** Turn the per-run request cache on (a site audit) or off. */
export function useRequestCache(on = true) {
  cache = on ? { map: new Map(), hits: 0, misses: 0 } : null;
}
export const requestCacheStats = () => (cache ? { hits: cache.hits, misses: cache.misses, entries: cache.map.size } : null);

async function rawFetch(startUrl, { method = "GET", accept = "*/*", maxBytes = MAX_HTML_BYTES, timeoutMs = FETCH_TIMEOUT_MS, body = true, binary = false } = {}) {
  const chain = [];
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const verdict = judgePublicUrl(current);
    if (!verdict.ok) return { ok: false, reason: verdict.reason, url: current, chain };
    current = verdict.url;
    let response;
    try {
      response = await fetch(current, {
        method,
        headers: { "User-Agent": CRAWLER_UA, Accept: accept },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { ok: false, reason: "unreachable", url: current, chain };
    }
    chain.push({ url: current, status: response.status });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      try {
        await response.body?.cancel();
      } catch {}
      if (!location) return { ok: true, url: current, chain, status: response.status, headers: headersOf(response), text: "" };
      try {
        current = new URL(location, current).toString();
      } catch {
        return { ok: false, reason: "http_error", url: current, chain, status: response.status };
      }
      continue;
    }
    const headers = headersOf(response);
    if (!body || method === "HEAD") {
      try {
        await response.body?.cancel();
      } catch {}
      return { ok: true, url: current, chain, status: response.status, headers, text: "" };
    }
    const declared = Number(headers.contentLength || 0);
    if (declared && declared > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {}
      return { ok: false, reason: "too_large", url: current, chain, status: response.status };
    }
    if (binary) {
      let buf;
      try {
        buf = Buffer.from(await response.arrayBuffer());
      } catch {
        return { ok: false, reason: "unreachable", url: current, chain, status: response.status };
      }
      if (buf.length > maxBytes) return { ok: false, reason: "too_large", url: current, chain, status: response.status };
      return { ok: true, url: current, chain, status: response.status, headers, body: buf, text: "" };
    }
    let text;
    try {
      text = await response.text();
    } catch {
      return { ok: false, reason: "unreachable", url: current, chain, status: response.status };
    }
    if (text.length > maxBytes) return { ok: false, reason: "too_large", url: current, chain, status: response.status };
    return { ok: true, url: current, chain, status: response.status, headers, text };
  }
  return { ok: false, reason: "too_many_redirects", url: current, chain };
}

function headersOf(response) {
  return {
    contentType: response.headers.get("content-type"),
    contentLength: response.headers.get("content-length"),
    contentLanguage: response.headers.get("content-language"),
    xRobotsTag: response.headers.get("x-robots-tag"),
    hsts: response.headers.get("strict-transport-security"),
    // 2.102: the security headers and the compression of the page itself.
    csp: response.headers.get("content-security-policy"),
    xContentTypeOptions: response.headers.get("x-content-type-options"),
    referrerPolicy: response.headers.get("referrer-policy"),
    xFrameOptions: response.headers.get("x-frame-options"),
    contentEncoding: response.headers.get("content-encoding"),
    cacheControl: response.headers.get("cache-control"),
    retryAfter: response.headers.get("retry-after"),
  };
}

/** Run async jobs with at most `limit` in flight, results in input order. */
export async function pool(items, limit, job) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await job(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
