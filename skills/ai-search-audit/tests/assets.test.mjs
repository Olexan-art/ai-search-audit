// The inline favicons are generated from assets/favicons/; the module must match the files, and
// every vendor the robots.txt check names must have one (a bot row without its mark is a hole).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { faviconsModule } from "../tools/favicons.mjs";
import { FAVICONS } from "../scripts/lib/favicons.mjs";
import { AI_BOTS } from "../scripts/vendor/vectorscope/robots.mjs";

test("scripts/lib/favicons.mjs is the generated module", () => {
  const committed = readFileSync(new URL("../scripts/lib/favicons.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.equal(committed, faviconsModule());
});

test("every crawler vendor has a favicon, and each is small", () => {
  for (const bot of AI_BOTS) assert.ok(FAVICONS[bot.vendor], bot.vendor);
  for (const [vendor, uri] of Object.entries(FAVICONS)) assert.ok(uri.length < 2000, `${vendor}: ${uri.length}`);
});

test("the GetLoopLoop mark is the Vectorscope skill's, vendored, and small", async () => {
  const { GLL_MARK } = await import("../scripts/vendor/vectorscope/brandmark.mjs");
  assert.ok(GLL_MARK.startsWith("data:image/webp;base64,") && GLL_MARK.length < 12000, String(GLL_MARK.length));
});

test("the shared look: weights up to 600, corners up to 8px, no gradient, no uppercase labels, no logo effect", async () => {
  const css = await import("../scripts/lib/css.mjs");
  const { GENERATED_CSS } = await import("../scripts/vendor/vectorscope/generatedText.mjs");
  const all = css.CSS + css.CSS_EXTRA + css.calmCss(GENERATED_CSS);
  assert.deepEqual([...all.matchAll(/font(?:-weight)?:([789]00)/g)].map((m) => m[0]), []);
  assert.deepEqual([...all.matchAll(/border-radius:(\d+)px/g)].map((m) => Number(m[1])).filter((n) => n > 8), []);
  assert.ok(!/gradient\(|text-transform:uppercase|@keyframes/.test(all));
});
