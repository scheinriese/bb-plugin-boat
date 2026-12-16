// Optional browser regression check. Uses the fictional preview's clock and
// engine, never a live bb. Run after starting team-preview-server.mjs:
// node scripts/team-held-capture.mjs <playwright-package-dir> <output-dir> [url]
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const { chromium } = createRequire(import.meta.url)(resolve(process.argv[2]));
const output = resolve(process.argv[3] ?? "build-shots/team-held");
const base = process.argv[4] ?? "http://127.0.0.1:4174";
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] });
const results = [];
try {
  const page = await browser.newPage({ timezoneId: "UTC" });
  // The owner opened the tray in the chief's chat before (it starts folded).
  await page.addInitScript(() => localStorage.setItem("boat.team.trayFolded:home-nora", "0"));
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const advance = async (ms) => page.evaluate(async (ms) => {
    const response = await fetch(`/fixture/advance?id=${document.body.dataset.fixture}`, {
      method: "POST", body: JSON.stringify({ ms }),
    });
    window.dispatchEvent(new Event("fixture-changed"));
    return response.json();
  }, ms);
  const send = (state) => state.asks.find((a) => a.title.startsWith("Book the car service"));
  for (const width of [1600, 390]) for (const theme of ["dark", "light"]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await page.emulateMedia({ reducedMotion: width === 390 ? "reduce" : "no-preference" });
    await page.goto(`${base}/?scene=tray-send-crowded&theme=${theme}`);
    const crowdedCancel = page.locator(".team-send-cancel");
    await crowdedCancel.waitFor();
    assert.equal(await page.locator('.team-ask[data-state="open"]').count(), 3);
    assert.equal(await page.locator(".team-receipt-row").count(), 0,
      "the held receipt is outside the three visible rows");
    assert.equal(await crowdedCancel.count(), 1, "Cancel is reachable during the initial 10 s");
    assert.match(await page.locator("[role=timer]").innerText(), /Sending in (30|29|28|27|26) s/);
    await crowdedCancel.focus();
    await page.screenshot({ path: join(output, `crowded-hold-${theme}-${width}.png`) });
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !document.querySelector(".team-send-cancel"));
    const cancelledCrowded = send(await advance(35_000));
    assert.equal(cancelledCrowded.state, "open");
    assert.equal(cancelledCrowded.after.ranAt, null);
    await page.screenshot({ path: join(output, `crowded-cancel-${theme}-${width}.png`) });
    await page.goto(`${base}/?scene=tray-held&theme=${theme}`);
    const cancel = page.locator(".team-send-cancel");
    await cancel.waitFor();
    const before = await page.locator("[role=timer]").innerText();
    await page.waitForTimeout(1100);
    assert.notEqual(await page.locator("[role=timer]").innerText(), before, "countdown ticks");
    await cancel.focus();
    assert.equal(await cancel.evaluate((el) => el === document.activeElement), true);
    const bounds = await cancel.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right, viewport: innerWidth,
        overflow: document.documentElement.scrollWidth - innerWidth, scroll: scrollX };
    });
    assert.ok(bounds.left >= 0 && bounds.right <= bounds.viewport && bounds.overflow <= 1 && bounds.scroll === 0,
      `Cancel and the whole page fit: ${JSON.stringify(bounds)}`);
    const name = `${theme}-${width}`;
    await page.screenshot({ path: join(output, `hold-${name}.png`) });
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !document.querySelector(".team-send-cancel"));
    let state = await advance(35_000);
    assert.equal(send(state).state, "open");
    assert.equal(send(state).answer, null);
    assert.equal(send(state).after.ranAt, null);
    assert.equal(state.members.find((m) => m.id === send(state).memberId).status, "active");
    assert.ok(state.incidents.every((i) => !i.title.startsWith("Disputed answer")));
    await page.locator('.team-ask[data-state="open"]').last().waitFor();
    await page.screenshot({ path: join(output, `cancel-${name}.png`) });

    await page.goto(`${base}/?scene=tray-send&theme=${theme}`);
    await page.locator(".team-send-cancel").waitFor();
    await advance(30_000);
    await page.waitForFunction(() => document.querySelector(".team-receipt-row")?.textContent.includes("can't be unsent"));
    assert.ok(await page.locator('.team-ask[data-state="open"] button').first().isEnabled(), "other rows remain interactive");
    await page.screenshot({ path: join(output, `receipt-${name}.png`) });
    await advance(9000);
    assert.equal(await page.locator(".team-receipt-row").count(), 1, "receipt remains before 10 s");
    await advance(1100);
    await page.waitForFunction(() => !document.querySelector(".team-receipt-row"));
    assert.equal(await page.locator(".team-send-cancel").count(), 0);
    const geometry = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - innerWidth,
      reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
    }));
    assert.ok(geometry.overflow <= 1, "no horizontal overflow");
    results.push({ theme, width, keyboardCancel: true, crowdedInitialCancel: true, noSendAfterCancel: true, receipt10s: true, ...geometry });
  }
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
writeFileSync(join(output, "results.json"), JSON.stringify(results, null, 2));
console.log(`Passed held-send browser checks in ${results.length} theme/size combinations`);
