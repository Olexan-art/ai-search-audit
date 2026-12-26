// passages.md: the part of a reading the agent needs for its judgement, as plain text.
// A reading is 150-200 KB of JSON (facts, layout, link checks); the passages are under a tenth of
// it. The agent reads this file and never opens reading.json.

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** The Markdown brief of one reading, or null for a refused reading. */
export function passagesBrief(reading) {
  if (!reading?.ok || !reading.vs) return null;
  const { page, passages } = reading.vs;
  const head = reading.facts?.head || {};
  const siteName = oneLine(head.og?.["og:site_name"]);
  const meta = [
    `url: ${page.url}`,
    `lang: ${head.lang || "?"}`,
    siteName ? `site name: ${siteName}` : null,
    `passages: ${passages.length}/${page.chunkCap}${page.capReached ? " (cap reached)" : ""}`,
  ].filter(Boolean);
  const lines = [`# ${oneLine(page.title) || "(no title)"}`, "", meta.join(" · ")];
  const h1 = Array.isArray(page.h1) ? page.h1.map(oneLine).filter(Boolean).join(" | ") : oneLine(page.h1);
  if (h1) lines.push(`h1: ${h1}`);
  const desc = oneLine(Array.isArray(page.metaDescription) ? page.metaDescription[0] : page.metaDescription);
  if (desc) lines.push(`description: ${desc}`);
  lines.push("", "Each passage: [index] role · heading, then its full text. `passage` in questions.json and style.json is this index.");
  for (const p of passages) {
    lines.push("", `[${p.index}] ${p.contentRole || "main"}${p.heading ? ` · ${oneLine(p.heading)}` : ""}`, String(p.text ?? "").trim());
  }
  return `${lines.join("\n")}\n`;
}

/** The brief's file name beside a reading: reading.json → reading.passages.md. */
export const briefPathFor = (readingPath) => readingPath.replace(/\.json$/i, "") + ".passages.md";
