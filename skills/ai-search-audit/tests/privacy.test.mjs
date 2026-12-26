// 2.114: a report is made to be sent to people, so it never names a folder of the computer that made
// it; and the agent reads the passages, not the whole reading. Real runs of both scripts are searched.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { localPatterns, pathPattern, scrubLocal } from "../scripts/lib/localPaths.mjs";
import { briefPathFor, passagesBrief } from "../scripts/lib/passagesBrief.mjs";
import { page, section } from "./helpers.mjs";

const script = (name) => fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url));
const root = mkdtempSync(join(tmpdir(), "asa-lite-privacy-"));
after(() => rmSync(root, { recursive: true, force: true }));
const USER = "zofia.markerson";
const home = join(root, "Users", USER);
mkdirSync(home, { recursive: true });
const env = { ...process.env, HOME: home, USERPROFILE: home, GETLOOPLOOP_NO_UPDATE_CHECK: "1" };
const run = (name, args) => execFileSync(process.execPath, [script(name), ...args], { env, cwd: home, encoding: "utf8" });

test("a saved page with a local path in it: no report file names the home folder or the user", () => {
  const local = join(home, "Documents", "draft.html");
  writeFileSync(join(home, "saved.html"), page({ title: `Draft ${local}`, body: section(`Open ${local}`) + `<a href="file:///${local.replaceAll("\\", "/")}">file</a>` + section("Beta") }));
  run("read", ["https://example.org/page", "--html", join(home, "saved.html"), "--final-url", "https://example.org/page", "--out", join(home, "reading.json")]);
  run("audit", [join(home, "reading.json"), "--html", join(home, "report.html"), "--md", join(home, "report.md"), "--json", join(home, "export.json")]);
  for (const f of ["report.html", "report.md", "export.json"]) {
    const text = readFileSync(join(home, f), "utf8");
    assert.ok(text.includes("example.org/page"), f);
    assert.ok(!/zofia/i.test(text), `${f} names the user`);
    assert.ok(text.includes("~"), `${f}: the path was there and was replaced`);
  }
});

test("reading.passages.md holds every passage in full, numbered as the judgement files number them, in far fewer characters", () => {
  const reading = JSON.parse(readFileSync(join(home, "reading.json"), "utf8"));
  const brief = readFileSync(join(home, "reading.passages.md"), "utf8");
  assert.equal(brief, passagesBrief(reading));
  assert.equal(briefPathFor("a/reading.json"), "a/reading.passages.md");
  for (const p of reading.vs.passages) {
    assert.ok(brief.includes(`[${p.index}] `), String(p.index));
    assert.ok(brief.includes(p.text.trim()), String(p.index));
  }
  assert.ok(brief.length < readFileSync(join(home, "reading.json"), "utf8").length / 3);
  assert.equal(passagesBrief({ ok: false }), null);
});

test("local paths are taken out in every spelling, and a page's own words are left alone", () => {
  const p = localPatterns(["C:\\Work Files\\O'Neil\\history"], { USERPROFILE: "C:\\Users\\Jan Kowalski", HOME: "/home/jkowalski" });
  for (const s of ["C:\\Users\\Jan Kowalski\\a.html", "C:\\\\Users\\\\Jan Kowalski\\\\a.html", "c:/users/jan kowalski/a.html", "file:///C:/Users/Jan%20Kowalski/a.html", "/c/Users/Jan Kowalski/a", "C:\\Users\\JANKOW~1\\AppData", "/home/jkowalski/x", "file:///home/jkowalski/x", "C:\\Work Files\\O&#39;Neil\\history\\e"]) {
    const got = scrubLocal(`see ${s} end`, p);
    assert.ok(!/kowal|neil/i.test(got), `${s} → ${got}`);
    assert.match(got, /^see ~.* end$/);
  }
  for (const s of ["https://example.org/home/jkowalski", "/home/jkowalski2/x", "Jan Kowalski wrote C:\\Users", "/homes"]) assert.equal(scrubLocal(s, p), s);
  for (const s of ["C:\\Users\\Jan Kow…", "C:\\Users\\Jan Kowalsk…", "C:/Users/J…", "/home/jkow…"]) assert.equal(scrubLocal(`see ${s} end`, p), "see ~… end", s);
  assert.equal(pathPattern("/root"), null);
  assert.equal(scrubLocal("https://me:pass@example.org/x", []), "https://example.org/x");
});
