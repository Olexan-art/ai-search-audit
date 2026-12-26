// Step 1 as a function: the page and everything around it, measured. The network happens here
// and nowhere else; step 2 (audit.mjs) only computes and draws. A refusal is a reading too: it
// carries the code, and for a page in Russian nothing of the page at all.

import { judgeRequestedUrl } from "../vendor/vectorscope/guards.mjs";
import { readPage } from "../vendor/vectorscope/reading.mjs";
import { fetchRobots, robotsReport } from "../vendor/vectorscope/robots.mjs";
import { renderPage } from "../vendor/vectorscope/render.mjs";
import { analyseHtml } from "../vendor/vectorscope/extract.mjs";
import { extractSections } from "../vendor/vectorscope/chunk.mjs";
import { declaredLanguagesFromHtml, judgeLanguage } from "../vendor/vectorscope/language.mjs";
import { isHtmlContentType } from "../vendor/vectorscope/nonPageUrl.mjs";
import { REFUSAL_CODE } from "../vendor/vectorscope/refusal.mjs";
import { hostingRecord, judgeRussianSite } from "../vendor/vectorscope/russianSite.mjs";
import { basename } from "node:path";
import { gzipSync } from "node:zlib";
import { guardedFetch } from "./net.mjs";
import { collectFacts, headingKey } from "./facts.mjs";
import { checkAlternates, checkImages, checkLinks, checkLlms, checkSite, checkSitemap, robotsSitemaps } from "./collect.mjs";
import { SHELL_MAX_WORDS, SHELL_ROOT_MAX_CHARS } from "./extras.mjs";
import { READING_SCHEMA, SKILL_VERSION } from "./version.mjs";

export { headingKey };


/** The chunker's sections of the kept text, the intro (title, h1, description) marked. */
export function keptSections(analysed) {
  const hasIntro = [analysed.title, (analysed.h1 || []).join(" "), analysed.metaDescription].some((x) => String(x || "").trim());
  return extractSections(analysed).map((s, i) => ({ heading: s.heading ?? null, text: s.text, ...(i === 0 && hasIntro ? { intro: true } : {}) }));
}

/** robots.txt for a page's origin, fetched once per site audit when a cache is given. */
export function robotsOnce(pageUrl, robotsCache) {
  if (!robotsCache) return fetchRobots(pageUrl);
  const origin = new URL(pageUrl).origin;
  if (!robotsCache.has(origin)) robotsCache.set(origin, fetchRobots(pageUrl));
  return robotsCache.get(origin);
}

/** Fetch the page itself; every failure becomes a refusal code. */
async function fetchPage(url) {
  const r = await guardedFetch(url, { accept: "text/html,application/xhtml+xml", noCache: true, retry: true });
  // The host asked for a longer break than a run can wait: refused by it, not out of reach.
  if (r.limited) return { ok: false, reason: "blocked", status: 429, chain: r.chain };
  if (!r.ok) return { ok: false, reason: r.reason === "too_many_redirects" ? "http_error" : r.reason, status: r.status, chain: r.chain };
  if ([401, 403, 429].includes(r.status)) return { ok: false, reason: "blocked", status: r.status, chain: r.chain };
  if (r.status >= 300) return { ok: false, reason: "http_error", status: r.status, chain: r.chain };
  if (!isHtmlContentType(r.headers.contentType)) return { ok: false, reason: "not_html", status: r.status, chain: r.chain };
  return { ok: true, url: r.url, chain: r.chain, status: r.status, headers: r.headers, html: r.text };
}

/** The rendered DOM's sections that the plain fetch does not have, each placed after the plain zone it follows. */
export function jsOnlyZones(plainFacts, renderedFacts) {
  const plain = new Set(plainFacts.headings.map((h) => headingKey(h.text)));
  const zoneOf = new Map();
  for (const z of plainFacts.zones) for (const h of z.headings) zoneOf.set(headingKey(h), z.id);
  const out = [];
  let after = plainFacts.zones.find((z) => z.kind === "hero")?.id ?? 0;
  for (const z of renderedFacts.zones) {
    const keys = z.headings.map(headingKey);
    const known = keys.find((k) => zoneOf.has(k));
    if (known !== undefined) {
      after = zoneOf.get(known);
      continue;
    }
    if (z.kind === "section" && keys.length && !keys.some((k) => plain.has(k)) && !z.hidden) out.push({ label: z.label, headings: z.headings.slice(0, 6), chars: z.chars, after });
  }
  return out;
}

/**
 * Read one page for the audit. Options:
 *   html, finalUrl     read a saved copy instead of fetching (then nothing else is fetched unless `network`)
 *   robotsText         a saved robots.txt for a saved page
 *   network            fetch robots.txt, sitemap, llms.txt, alternates and links (default: true unless html is given)
 *   render             also render the page in a local headless browser and compare
 *   savedAt            with html: when the saved copy was taken (ISO); the reading is dated then,
 *                      so a history timeline puts it where it belongs, and it stays marked saved
 *   robotsCache        a Map shared by the pages of one site audit: robots.txt fetched once per origin
 *   hostingCache       a Map shared by the pages of one site audit: the hosting country asked once per host
 *   deps               { lookup, fetch } for the hosting check, replaced in tests
 */
export async function readAudit({ url, html, finalUrl, robotsText, network, render = false, onHtml, now = new Date(), savedAt = null, robotsCache = null, hostingCache = null, deps }) {
  const when = typeof html === "string" && savedAt ? new Date(savedAt) : now;
  if (Number.isNaN(when.getTime())) throw new Error(`savedAt is not a date: ${savedAt}`);
  const base = { schema: READING_SCHEMA, skillVersion: SKILL_VERSION, createdAt: when.toISOString(), requestedInput: String(url ?? "") };
  const verdict = judgeRequestedUrl(url);
  if (!verdict.ok) return { ...base, ok: false, reasonCode: verdict.reason };
  const urlKey = verdict.url;
  const saved = typeof html === "string";
  const online = network ?? !saved;

  // 2.108: a Russian domain zone or a server in Russia refuses before the page is fetched; a
  // Russian-language version of the site refuses after it (Vectorscope's judgeRussianSite, in that
  // order). The hosting country is asked only when the page itself is fetched.
  const refuse = (judged, pageUrl) => ({
    ...base,
    ok: false,
    reasonCode: judged.refusal.reasonCode,
    refusal: judged.refusal,
    page: { url: pageUrl, requestedUrl: urlKey },
    hosting: hostingRecord(judged.hosting),
  });
  const remember = (place) => {
    if (hostingCache && place?.host && place.status !== "not_checked") hostingCache.set(place.host, place);
    return place;
  };
  const before = await judgeRussianSite({ url: urlKey, network: !saved, hosting: hostingCache?.get(new URL(urlKey).hostname), deps });
  remember(before.hosting);
  if (before.refusal) return refuse(before, urlKey);

  let page;
  if (saved) {
    page = { ok: true, url: finalUrl || urlKey, chain: [], status: null, headers: {}, html, saved: true };
  } else {
    page = await fetchPage(urlKey);
    if (!page.ok) return { ...base, ok: false, reasonCode: page.reason, ...(page.status ? { status: page.status } : {}), fetch: { requestedUrl: urlKey, chain: page.chain || [] } };
  }
  if (onHtml) onHtml(page.html, page.url);

  const finalHost = new URL(page.url).hostname;
  const after = await judgeRussianSite({ url: urlKey, finalUrl: page.url, html: page.html, contentLanguage: page.headers.contentLanguage, network: !saved, hosting: hostingCache?.get(finalHost) ?? before.hosting, deps });
  remember(after.hosting);
  if (after.refusal) return refuse(after, page.url);
  const hosting = hostingRecord(after.hosting);

  // Pages in Russian are not analysed: decided before anything else is read, and nothing kept.
  const analysed = analyseHtml({ html: page.html, url: page.url });
  const language = judgeLanguage({ declared: declaredLanguagesFromHtml(page.html, page.headers.contentLanguage), text: analysed.bodyText || "" });
  if (language.russian) {
    return {
      ...base,
      ok: false,
      reasonCode: REFUSAL_CODE,
      refusal: { reasonCode: REFUSAL_CODE, signal: "language" },
      page: { url: page.url, requestedUrl: urlKey },
      hosting,
      language: { basis: language.basis, declared: language.declared, cyrillicWords: language.cyrillicWords, markerWords: language.markerWords, otherWords: language.otherWords },
    };
  }

  const vs = await readPage({ url: urlKey, html: page.html, finalUrl: page.url, robots: "skip" });
  if (!vs.ok) return { ...base, ok: false, reasonCode: vs.reasonCode, fetch: { requestedUrl: urlKey, finalUrl: page.url, chain: page.chain } };

  const facts = collectFacts(page.html, page.url);
  // The kept text's own sections, as the chunker splits it: the writing patterns, the keyword and
  // the language versions' numbers read these, so all three see what a retriever sees.
  facts.sections = keptSections(analysed);

  let robotsFetched;
  if (online) robotsFetched = await robotsOnce(page.url, robotsCache);
  else if (typeof robotsText === "string") robotsFetched = { status: "ok", url: `${new URL(page.url).origin}/robots.txt`, httpStatus: null, text: robotsText };
  else robotsFetched = { status: "not_checked" };
  const robots = { ...robotsReport(robotsFetched, page.url), sitemaps: robotsSitemaps(robotsFetched.text) };

  const canonical = vs.technical?.canonical?.resolved || null;
  const pageUrls = [page.url, urlKey, canonical].filter(Boolean);
  // Side by side (2.114): each is independent of the others, and net.mjs keeps any one host to
  // HOST_CONCURRENCY requests at a time, so a slow site costs the longest check, not their sum.
  const [sitemap, llms, alternates, links, images, site] = online
    ? await Promise.all([
        checkSitemap(page.url, robotsFetched.text, pageUrls, { now: now.getTime() }),
        checkLlms(page.url),
        checkAlternates(page.url, facts.head.hreflang),
        checkLinks(facts.links),
        checkImages(facts.images),
        checkSite(page.url, facts.extras, { canonical, now: now.getTime(), ogImage: facts.head.og["og:image"] || null }),
      ])
    : [null, null, null, null, null, null];

  // A single-page app shell: an app root with almost no text, and scripts to fill it. Then the
  // render runs on its own (when a local browser is found), so the JavaScript-only text is measured.
  const emptyRoots = facts.extras.roots.filter((x) => x.chars < SHELL_ROOT_MAX_CHARS);
  const shell = { detected: vs.page.wordCount < SHELL_MAX_WORDS && emptyRoots.length > 0 && facts.head.scripts.total > 0, roots: emptyRoots.map((x) => x.selector), words: vs.page.wordCount, scripts: facts.head.scripts.total };
  const autoRender = shell.detected && !render && online;

  let rendered = null;
  if (render || autoRender) {
    const result = await renderPage(page.url);
    if (!result.ok) rendered = { ok: false, reason: result.reason, browser: result.browser ? basename(result.browser) : null, auto: autoRender };
    else {
      const js = await readPage({ url: urlKey, html: result.html, finalUrl: page.url, robots: "skip" });
      const jsFacts = collectFacts(result.html, page.url);
      rendered = {
        ok: true,
        browser: basename(result.browser),
        wordCount: js.ok ? js.page.wordCount : 0,
        passages: js.ok ? js.passages.length : 0,
        charsIndexed: js.ok ? js.page.charsIndexed : 0,
        headings: js.ok ? js.page.headings : 0,
        jsZones: jsOnlyZones(facts, jsFacts),
        auto: autoRender,
      };
    }
  }

  return {
    ...base,
    ok: true,
    reasonCode: "ok",
    fetch: {
      requestedUrl: urlKey,
      finalUrl: page.url,
      saved,
      ...(saved && savedAt ? { savedAt: when.toISOString() } : {}),
      chain: page.chain,
      status: page.status,
      contentType: page.headers.contentType ?? null,
      xRobotsTag: page.headers.xRobotsTag ?? null,
      hsts: page.headers.hsts ?? null,
      contentLanguage: page.headers.contentLanguage ?? null,
      // 2.102: what the security-header and compression checks read, and the page gzipped here once,
      // so the compression check has its saving without a second request.
      csp: page.headers.csp ?? null,
      xContentTypeOptions: page.headers.xContentTypeOptions ?? null,
      referrerPolicy: page.headers.referrerPolicy ?? null,
      xFrameOptions: page.headers.xFrameOptions ?? null,
      contentEncoding: page.headers.contentEncoding ?? null,
      cacheControl: page.headers.cacheControl ?? null,
      gzipBytes: saved ? null : gzipSync(Buffer.from(page.html, "utf8")).length,
    },
    hosting,
    facts,
    vs: { page: vs.page, passages: vs.passages, technical: vs.technical, losses: vs.losses, layout: vs.layout, ...(rendered?.ok ? { render: { ok: true, browser: rendered.browser, wordCount: rendered.wordCount, passages: rendered.passages, charsIndexed: rendered.charsIndexed, headings: rendered.headings } } : {}) },
    robots,
    sitemap,
    llms,
    alternates,
    links,
    images,
    site,
    shell,
    render: rendered,
  };
}
