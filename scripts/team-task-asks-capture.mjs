// Optional browser regression check: two tray asks that both name their task.
// A push task's ship ask opens its own confirm (the commits Harbormaster
// read), counts down its hold with Cancel and ships; it never opens Merge or
// says "no pull request to merge". A pull request task's Review ask still
// hands off to the Merge form. Uses the fictional preview's clock and engine,
// never a live bb. Run after starting team-preview-server.mjs:
// node scripts/team-task-asks-capture.mjs <playwright-package-dir> <output-dir> [url]
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const { chromium } = createRequire(import.meta.url)(resolve(process.argv[2]));
const output = resolve(process.argv[3] ?? "build-shots/team-task-asks");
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
  // Every tap's request to the fictional plugin, in order.
  let calls = [];
  page.on("request", (request) => {
    if (request.url().includes("/fixture/mutate")) calls.push(JSON.parse(request.postData()));
  });
  const advance = async (ms) => page.evaluate(async (ms) => {
    const response = await fetch(`/fixture/advance?id=${document.body.dataset.fixture}`, { method: "POST", body: JSON.stringify({ ms }) });
    window.dispatchEvent(new Event("fixture-changed"));
    return response.json();
  }, ms);
  const card = (title) => page.locator("article.team-ask").filter({ hasText: title });
  const noMergeError = async () =>
    assert.doesNotMatch(await page.locator(".preview-banner-slot").innerText(), /no pull request to merge/i);
  for (const width of [1440, 390]) for (const theme of ["dark", "light"]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await page.goto(`${base}/?scene=tray-task-asks&theme=${theme}`);
    // A confirm's token expires on the fixture's clock: the page reads the same moment.
    const moment = await page.evaluate(async () =>
      (await (await fetch(`/fixture/state?id=${document.body.dataset.fixture}`)).json()).now);
    await page.clock.setSystemTime(new Date(moment));
    calls = [];
    const name = `${theme}-${width}`;
    const ship = card("Ship the sticky header");
    const merge = card("Review and merge the checkout fix");
    await ship.getByRole("button", { name: "Ship to Web app main" }).waitFor();
    await merge.getByRole("button", { name: "Merge PR #128 into main" }).waitFor();
    await page.screenshot({ path: join(output, `asks-${name}.png`) });

    // Ship: the ship confirm with the commits Harbormaster read, not Merge.
    await ship.getByRole("button", { name: "Ship to Web app main" }).click();
    await ship.getByText("2 commits onto main").waitFor();
    await ship.locator(".team-confirm button[data-kind=primary]:not([disabled])").waitFor();
    assert.match(await ship.innerText(), /Make the header sticky · 2 commits onto main · head 3f9c2e1/);
    assert.doesNotMatch(await ship.innerText(), /Review the merge in the task chat|Open merge confirmation/);
    await noMergeError();
    await page.screenshot({ path: join(output, `ship-confirm-${name}.png`) });
    await ship.locator(".team-confirm button[data-kind=primary]").click();
    // The held send: 30 s with Cancel, in the ship's own words.
    const timer = page.locator("[role=timer]").filter({ hasText: /Shipping in \d+ s/ });
    await timer.waitFor();
    assert.equal(await page.locator(".team-send-cancel").count(), 1, "Cancel during the hold");
    await noMergeError();
    await page.screenshot({ path: join(output, `ship-held-${name}.png`) });
    const shipped = (await advance(31_000)).asks.find((a) => a.title === "Ship the sticky header");
    assert.equal(shipped.state, "answered");
    assert.ok(shipped.after.ranAt, "shipped and recorded on the ask");
    // Shipped: like any ship ask, it leaves the tray once its hold is over.
    await ship.waitFor({ state: "detached" });
    assert.equal(await page.locator("[role=timer]").count(), 0);
    await noMergeError();
    await page.screenshot({ path: join(output, `shipped-${name}.png`) });
    assert.deepEqual(calls.map((c) => c.method), ["answerAsk", "openAskConfirm", "confirmAsk"], "the ship never asked for a merge");

    // Merge: the pull request's Review ask still hands off to the Merge form.
    calls = [];
    await merge.getByRole("button", { name: "Merge PR #128 into main" }).click();
    await merge.getByText("Review the merge in the task chat.").waitFor();
    assert.deepEqual(calls.map((c) => c.method), ["answerAsk", "requestMerge"]);
    const request = calls[1].input;
    assert.equal(request.id, "t_checkout");
    assert.equal(request.from, "page");
    assert.equal(request.teamAsk.id, calls[0].input.askId);
    assert.doesNotMatch(await merge.innerText(), /commits onto main/, "no ship facts on a merge");
    await noMergeError();
    await page.screenshot({ path: join(output, `merge-handoff-${name}.png`) });
    results.push({ theme, width, shipConfirm: true, held: true, shipped: true, mergeHandoff: true });
  }
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
writeFileSync(join(output, "browser-checks.json"), JSON.stringify(results, null, 2));
console.log("Both themes, desktop and phone: the task-linked ship ask ships through its confirm and hold; the Review ask hands off to Merge.");
