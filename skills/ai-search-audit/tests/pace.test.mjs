// 2.114: the audit slows down when a host asks: Retry-After is waited for, a 429 turns the host to one
// request at a time, a long break ends the requests to it, and what was left is never called broken.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { guardedFetch, HOST_CONCURRENCY, hostState, LIMIT_STRIKES, pool, resetHosts, retryAfterMs } from "../scripts/lib/net.mjs";
import { checkLinks } from "../scripts/lib/collect.mjs";
import { readAudit } from "../scripts/lib/reading.mjs";
import { hostingDeps, page, section } from "./helpers.mjs";

beforeEach(resetHosts);
async function served(answer, fn) {
  const original = globalThis.fetch;
  const log = [];
  let busy = 0;
  const hosts = {};
  globalThis.fetch = async (url, init = {}) => {
    const e = { url: String(url), method: init.method || "GET", at: Date.now(), busy: ++busy };
    log.push(e);
    const host = new URL(e.url).host;
    e.same = hosts[host] = (hosts[host] || 0) + 1;
    await new Promise((r) => setTimeout(r, 15));
    busy--;
    hosts[host]--;
    const { status = 200, headers = {}, body = "" } = answer(e, log);
    return new Response(init.method === "HEAD" ? null : body, { status, headers: { "content-type": "text/html", ...headers } });
  };
  try {
    return await fn(log);
  } finally {
    globalThis.fetch = original;
  }
}

test("Retry-After: seconds, an HTTP date, or nothing", () => {
  assert.equal(retryAfterMs("2"), 2000);
  assert.equal(retryAfterMs("Sat, 17 Oct 2026 09:00:05 GMT", Date.parse("2026-10-17T09:00:00Z")), 5000);
  assert.equal(retryAfterMs("Sat, 17 Oct 2026 08:00:00 GMT", Date.parse("2026-10-17T09:00:00Z")), 0);
  assert.equal(retryAfterMs(null), null);
  assert.equal(retryAfterMs("soon"), null);
});

test("a 429 with Retry-After is waited for and asked again, one request at a time from then on", async () => {
  let first = true;
  await served(() => (first ? ((first = false), { status: 429, headers: { "retry-after": "1" } }) : {}), async (log) => {
    const r = await guardedFetch("https://slow.example/a");
    assert.equal(r.status, 200);
    assert.ok(log[1].at - log[0].at >= 990, `${log[1].at - log[0].at} ms`);
    await pool(Array.from({ length: 12 }, (_, i) => `https://slow.example/p${i}`), 12, (u) => guardedFetch(u));
    assert.equal(Math.max(...log.map((e) => e.busy)), 1);
    assert.deepEqual(hostState("https://slow.example/"), { limited: true, closed: false, refusals: 1 });
  });
});

test("another host keeps its own pace", async () => {
  await served((e) => (e.url.includes("slow.") ? { status: 429 } : {}), async (log) => {
    await guardedFetch("https://slow.example/a");
    await pool(Array.from({ length: 12 }, (_, i) => `https://fast.example/p${i}`), 12, (u) => guardedFetch(u));
    assert.equal(Math.max(...log.map((e) => e.busy)), HOST_CONCURRENCY);
  });
});

test("a long Retry-After ends the requests to that host; its links are not verified, never broken", async () => {
  await served(() => ({ status: 503, headers: { "retry-after": "600" } }), async (log) => {
    const links = Array.from({ length: 10 }, (_, i) => ({ url: `https://busy.example/p${i}`, internal: false, zone: null, path: "", text: "" }));
    const r = await checkLinks([{ ...links[0] }]);
    const n = log.length;
    const all = await checkLinks(links.slice(1));
    assert.equal(log.length, n, "nothing more was sent");
    assert.equal(r.checked, 1);
    assert.ok(all.results.every((x) => x.verdict === "unverified"));
  });
});

test("a host that keeps refusing is left alone after a few answers", async () => {
  await served(() => ({ status: 429, headers: { "retry-after": "0" } }), async (log) => {
    for (let i = 0; i < 10; i++) await guardedFetch(`https://no.example/p${i}`);
    assert.equal(log.length, LIMIT_STRIKES);
    assert.equal(hostState("https://no.example/").closed, true);
  });
});

test("the checks around a page run side by side, never more than HOST_CONCURRENCY requests to a host", async () => {
  const url = "https://example.org/p";
  const links = Array.from({ length: 12 }, (_, i) => `<a href="/l${i}">Link ${i}</a>`).join("");
  await served((e) => (e.url === url ? { body: page({ body: section("One") + links }) } : { status: 404 }), async (log) => {
    const r = await readAudit({ url, deps: hostingDeps() });
    assert.equal(r.ok, true);
    assert.ok(r.links.checked >= 12);
    const busiest = Math.max(...log.filter((e) => new URL(e.url).host === "example.org").map((e) => e.same));
    assert.ok(busiest > 1 && busiest <= HOST_CONCURRENCY, String(busiest));
    const first = (part) => log.findIndex((e) => e.url.includes(part));
    assert.ok(first("/llms.txt") < first("/l5"), "llms.txt does not wait for the links, nor the links for it");
  });
});
