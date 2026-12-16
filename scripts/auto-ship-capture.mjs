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
  // Nothing in settings turns it on or resumes it: the page says how, and links to the chat.
  "delivery-asking": [/Ships automatically after independent review/, /\(Harbormaster runs them itself\)/, /To turn it on, send this in Web app's orchestrator chat, as a message of its own: Turn on auto-ship/, /This page can only turn it off/, /Open its chat/, /Keep asking me/, /Pause all auto-ships/],
  "delivery-starting": [/Auto-ship turns on in \d+ s/, /Cancel/],
  "delivery-on": [/Auto-ship is on: work ships to main after independent review/, /Shipping in \d+ s: Cart drawer totals/, /Running the checks: Keyboard focus in the nav/, /Pause/, /Turn off/, /Turn on auto-ship for this project/, /Auto-ship failed: Search filters/],
  "delivery-paused": [/Auto-ship is paused/, /To resume it, send “Resume auto-ship” in the orchestrator's chat, as a message of its own/, /Open its chat/, /Pause all auto-ships/],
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
        // No button turns it on or resumes it.
        if (scene.startsWith("delivery")) assert.equal(await page.getByRole("button", { name: /^(turn on|enable|resume)/i }).count(), 0, `${name}: no turn-on button`);
      }
  assert.deepEqual(errors, [], "no page errors");
} finally {
  await browser.close();
}
writeFileSync(join(output, "results.json"), JSON.stringify(results, null, 2));
console.log(`Checked ${results.length} captures in ${output}`);
