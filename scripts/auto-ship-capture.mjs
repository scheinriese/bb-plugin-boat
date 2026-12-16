// Optional browser check of auto delivery's screens (docs/team/SPEC.md §5.12):
// Project settings → Delivery and Your move's "Shipped automatically" row, at
// 1600 and 390 px, dark and light. Install Playwright outside this repository,
// start the fixture preview (node scripts/team-preview-server.mjs), then:
// node scripts/auto-ship-capture.mjs <playwright-package-dir> <output-dir> [base-url]
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require(resolve(process.argv[2]));
const output = resolve(process.argv[3] ?? "build-shots/auto-ship");
const base = process.argv[4] ?? "http://127.0.0.1:4174";
mkdirSync(output, { recursive: true });
const says = {
  "today-auto-shipped": [/Shipped automatically: Sticky header on mobile/, /Shipped automatically: Footer links on every docs page/, /Auto-ship failed: Cart drawer totals/, /Undo/, /Auto-ship settings/],
  "delivery-asking": [/Ships automatically after independent review/, /Turn on auto-ship/, /Keep asking me/, /Pause all auto-ships/],
  "delivery-starting": [/Auto-ship turns on in \d+ s/, /Cancel/],
  "delivery-on": [/Auto-ship is on: work ships to main after independent review/, /Shipping in \d+ s: Cart drawer totals/, /Pause/, /Turn off/, /turn on auto-ship for the web app/],
  "delivery-paused": [/Paused: all auto-ships are paused/, /Resume all/],
};
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN ?? "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
const results = [];
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const scene of Object.keys(says))
    for (const width of [1600, 390])
      for (const theme of ["dark", "light"]) {
        await page.setViewportSize({ width, height: width > 800 ? 1000 : 844 });
        await page.goto(`${base}/?scene=${scene}&theme=${theme}`, { waitUntil: "networkidle" });
        const facts = await page.evaluate(() => ({
          overflow: document.documentElement.scrollWidth - innerWidth,
          text: document.body.innerText,
        }));
        const name = `${scene}-${theme}-${width}`;
        // Today scrolls inside its pane: bring the automatic ships into view.
        if (scene.startsWith("today")) await page.getByText(/^Shipped automatically: Sticky header/).first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(output, `${name}.png`) });
        results.push({ name, overflow: facts.overflow });
        assert.ok(facts.overflow <= 1, `${name}: no horizontal overflow`);
        for (const pattern of says[scene]) assert.match(facts.text, pattern, `${name}: ${pattern}`);
      }
  assert.deepEqual(errors, [], "no page errors");
} finally {
  await browser.close();
}
writeFileSync(join(output, "results.json"), JSON.stringify(results, null, 2));
console.log(`Checked ${results.length} captures in ${output}`);
