// The last guard before a file that people share is written (2.114). No report, Markdown summary or export
// may name a folder of the computer that made it: such a path usually holds the user's name. The
// code never puts one there on purpose; a saved page or an older export can still carry one, so
// every shared file passes through scrubLocal() on its way to the disk.

import { homedir } from "node:os";

const quoteRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const htmlOf = (s) => s.replace(/&/g, "&amp;").replace(/'/g, "&#39;").replace(/"/g, "&quot;");
// One or more separators, plain, JSON-escaped or percent-encoded.
const SEP = String.raw`(?:[\\/]|%5c|%2f|&#92;|&#47;)+`;

/** A pattern for one folder in every spelling a file can hold it in: C:\x, C:\\x, C:/x, /c/x, file:///C:/x, percent-encoded. */
export function pathPattern(dir) {
  const parts = String(dir ?? "").split(/[\\/]+/).filter(Boolean);
  const drive = /^[a-z]:$/i.test(parts[0] || "") ? parts.shift()[0] : null;
  // "/root" or "C:\Users" alone names nobody, and replacing it would change a page's own words.
  if (parts.length < 2) return null;
  const seg = parts.map((p) => `(?:${[...new Set([p, encodeURIComponent(p), htmlOf(p)])].map(quoteRe).join("|")})`);
  // Windows also writes a long name as its short form, ABCDEF~1.
  if (drive && parts[parts.length - 1].length > 8) {
    const last = parts[parts.length - 1].replace(/[ .]/g, "");
    seg[seg.length - 1] = `(?:${seg[seg.length - 1]}|${quoteRe(last.slice(0, 6))}(?:~|%7e)\\d)`;
  }
  // A label is clipped, so a path can end in the middle of the name: the part that is left goes too.
  const name = parts[parts.length - 1];
  const cut = [...name].slice(0, -1).reduceRight((rest, ch) => `${quoteRe(ch)}${rest ? `(?:${rest})?` : ""}`, "");
  const lastSeg = seg.pop();
  const end = `(?:${lastSeg}(?![\\w-])${cut ? `|${cut}(?=…|["'<&]|$)` : ""})`;
  const root = drive ? `(?:${drive}(?::|%3a)${SEP}|(?:/mnt)?/${drive}/)` : "/";
  return new RegExp(`(?:file:/*(?=/)|file:/+(?=[a-z](?::|%3a))|(?<![\\w.~-]))${root}${[...seg, end].join(SEP)}`, "gi");
}

/** The folders that must never be named: the user's home, however the system spells it, and any given (the history folder). */
export function localPatterns(extra = [], env = process.env) {
  const dirs = new Set([homedir(), env.USERPROFILE, env.HOME, ...extra].filter(Boolean));
  // The longest first, so a folder inside the home folder goes whole.
  return [...dirs].sort((a, b) => b.length - a.length).map(pathPattern).filter(Boolean);
}

/** The text with every one of those folders replaced by "~". */
export function scrubLocal(text, patterns = localPatterns()) {
  let out = String(text);
  for (const re of patterns) out = out.replace(re, "~");
  // An address given as https://name:password@host is shown without the name and the password.
  return out.replace(/(https?:\/\/)[^\s/@"'<>&]+:[^\s/@"'<>&]*@/gi, "$1");
}
