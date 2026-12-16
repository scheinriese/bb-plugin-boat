// node scripts/team-merge-capture.mjs <playwright-package-dir> <output-dir> [base-url]
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const { chromium } = createRequire(import.meta.url)(resolve(process.argv[2]));
const output = resolve(process.argv[3] ?? "build-shots/team-merge");
const base = process.argv[4] ?? "http://127.0.0.1:4186";
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN ?? "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
const results = [];
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, timezoneId: "UTC" });
  // The owner opened the tray in the chief's chat before (it starts folded).
  await page.addInitScript(() => localStorage.setItem("boat.team.trayFolded:home-nora", "0"));
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const theme of ["dark", "light"]) {
    await page.goto(`${base}/?scene=merge-flow&theme=${theme}`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: /^Merge/ }).waitFor();
    await page.screenshot({ path: join(output, `${theme}-ask.png`) });
    assert.equal(await page.locator(".boat-ship-form").count(), 0);
    await page.getByRole("button", { name: /^Merge/ }).click();
    await page.getByRole("heading", { name: "Merge PR #128 into main?" }).waitFor();
    assert.equal(await page.locator(".boat-ship-form").count(), 1);
    assert.equal(await page.locator(".team-merge-checks").count(), 0);
    assert.match(await page.locator("h1").innerText(), /task chat/);
    await page.screenshot({ path: join(output, `${theme}-confirmation.png`) });
    await page.getByRole("button", { name: "Not now", exact: true }).click();
    assert.equal(await page.locator(".boat-ship-form").count(), 0);
    assert.equal(await page.locator(".team-receipt").count(), 0);
    await page.getByRole("button", { name: /^Merge/ }).click();
    await page.locator(".boat-ship-form button[type=submit]").click();
    await page.getByText(/merged 15:53/).waitFor();
    assert.equal(await page.locator(".boat-ship-form").count(), 0);
    assert.match(await page.locator(".team-receipt").innerText(), /Approved 15:52 · merged 15:53 · can't be undone/);
    assert.doesNotMatch(await page.locator(".team-receipt").innerText(), /3f2a9c1|Checkout tests|PR #128/);
    await page.screenshot({ path: join(output, `${theme}-receipt.png`) });
    results.push({ theme, ask: true, sharedComponent: true, cancellation: true, receipt: true });
  }
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
writeFileSync(join(output, "browser-checks.json"), JSON.stringify(results, null, 2));
console.log("Both themes: ask → shared Merge confirmation → receipt; cancellation and no duplicated PR facts passed.");
