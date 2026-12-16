// Optional browser check of the Team ask tray and strip against the handoff
// redlines (docs/team/design/HANDOFF.md §3.4–3.6). Install Playwright outside
// this repository, start the fixture preview, then:
// node scripts/team-asks-capture.mjs <playwright-package-dir> <output-dir> [base-url]
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require(resolve(process.argv[2]));
const output = resolve(process.argv[3] ?? "build-shots/team-asks");
const base = process.argv[4] ?? "http://127.0.0.1:4174";
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN ?? "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox"],
});
const results = [];
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const shots = [
    ["tray", 1600, "dark", true],
    ["tray", 1600, "light", true],
    ["tray-0900", 1600, "dark", false],
    ["tray-receipt", 1600, "dark", false],
    ["tray-many", 1600, "dark", false],
    ["tray-folded", 1600, "dark", false],
    ["tray-reconfirm", 1600, "dark", false],
    ["tray-ship-confirm", 1600, "dark", false],
    ["tray-ship-confirm", 1600, "light", false],
    ["tray-ship-confirm", 390, "dark", false],
    ["tray-ship-held", 1600, "dark", false],
    ["tray-ship-failed", 1600, "dark", false],
    ["strip", 1600, "dark", false],
    ["strip", 1600, "light", false],
    ["tray", 390, "dark", false],
    ["strip", 390, "dark", false],
    ["today", 1600, "dark", false],
    // The calm tray: folded to one line by default, and opened, with long labels on a phone.
    ["tray-calm", 1600, "dark", false],
    ["tray-calm", 390, "light", false],
    ["tray-calm-open", 1600, "light", false],
    ["tray-calm-open", 390, "dark", false],
    ["tray-calm-open", 390, "light", false],
    // A long project name and release branch: the whole label, on a phone too.
    ["tray-long-labels", 390, "dark", false],
    ["tray-long-labels", 390, "light", false],
    ["tray-long-labels", 1600, "dark", false],
    // Folded with a long recommended label: two lines at most, on a phone too.
    ["tray-long-labels-folded", 390, "dark", false],
    ["tray-long-labels-folded", 390, "light", false],
    ["tray-long-labels-folded", 1600, "dark", false],
    // Every other surface with an ask action, the long label on a phone above all:
    // the full confirmation, the ask's own page, the board's detail, Today.
    ["confirm-long-labels", 390, "dark", false],
    ["confirm-long-labels", 390, "light", false],
    ["confirm-long-labels", 1600, "dark", false],
    ["ask-long-labels", 390, "dark", false],
    ["ask-long-labels", 1600, "light", false],
    ["board-long-labels", 390, "dark", false],
    ["board-long-labels", 1600, "dark", false],
    ["confirm", 390, "dark", false],
    ["today", 390, "dark", false],
    ["today-long-options", 390, "light", false],
  ];
  for (const [scene, width, theme, card] of shots) {
    await page.setViewportSize({ width, height: width > 800 ? 1000 : 844 });
    await page.goto(
      `${base}/?scene=${scene}&theme=${theme}${card ? "&card=1" : ""}`,
      { waitUntil: "networkidle" },
    );
    const facts = await page.evaluate(() => {
      const box = (el) => el?.getBoundingClientRect();
      const style = (el) => (el ? getComputedStyle(el) : null);
      const tray = document.querySelector(".team-ask-tray");
      const strip = document.querySelector(".team-ask-strip");
      const head = document.querySelector(".team-tray-toggle");
      const row = document.querySelector(".team-ask-tray .team-ask[data-state='open']");
      const title = row?.querySelector("h3");
      const button = row?.querySelector(".team-actions button");
      const stripRow = document.querySelector(".team-strip-row");
      const smallButton = stripRow?.querySelector(".team-actions button");
      const composer = document.querySelector(".preview-input");
      return {
        trays: document.querySelectorAll(".team-ask-tray").length,
        strips: document.querySelectorAll(".team-ask-strip").length,
        cardTeam: document.querySelectorAll(".preview-context-card .team-ask-tray, .preview-context-card .team-ask").length,
        overflow: document.documentElement.scrollWidth - innerWidth,
        tray: tray && {
          width: box(tray).width,
          radius: style(tray).borderTopLeftRadius,
          border: style(tray).borderTopColor,
          background: style(tray).backgroundColor,
          rows: tray.querySelectorAll(".team-ask").length,
          showAll: !!tray.querySelector(".team-tray-all"),
          bottomGap: composer ? box(composer).top - box(tray).bottom : null,
          height: box(tray).height,
          title: tray.querySelector(".team-tray-toggle")?.getAttribute("title") ?? "",
          hintLines: (() => {
            const hint = tray.querySelector(".team-tray-hint");
            return hint ? Math.round(box(hint).height / parseFloat(style(hint).lineHeight)) : 0;
          })(),
        },
        head: head && { height: box(head).height, padding: style(head).padding },
        row: row && {
          padding: style(row).padding,
          title: `${style(title).fontSize}/${style(title).lineHeight} ${style(title).fontWeight}`,
          button: `${style(button).fontSize}/${style(button).lineHeight} ${style(button).paddingTop} ${style(button).paddingLeft} r${style(button).borderTopLeftRadius} h${box(button).height}`,
          face: box(row.querySelector(".team-avatar")).width,
        },
        strip: strip && {
          rowHeight: stripRow ? box(stripRow.parentElement).height : null,
          radius: stripRow ? style(stripRow.parentElement).borderTopLeftRadius : null,
          button: smallButton ? box(smallButton).height : null,
          visibleButtons: stripRow
            ? [...stripRow.querySelectorAll(".team-actions button")].every(
                (b) =>
                  box(b).right <= Math.min(innerWidth, box(stripRow).right) + 0.5 &&
                  box(b).left >= box(stripRow).left &&
                  box(b).top >= box(stripRow).top - 0.5 &&
                  box(b).bottom <= box(stripRow).bottom + 0.5,
              )
            : null,
        },
        composerVisible: composer ? box(composer).bottom <= innerHeight + 1 && box(composer).height > 40 : null,
        // A label is never cut: no button scrolls its text or runs past its surface.
        clipped: [...document.querySelectorAll(".team-ask-tray .team-actions button, .team-ask-strip .team-actions button")]
          .filter((b) => {
            const surface = box(b.closest(".team-ask-tray, .team-ask-strip"));
            return b.scrollWidth > b.clientWidth + 1 || box(b).right > surface.right + 0.5;
          })
          .map((b) => b.textContent),
        // No visible button anywhere is wider than its container, runs past it
        // or the window, or overflows its own text.
        oversized: [...document.querySelectorAll("button")]
          .filter((b) => {
            const r = box(b);
            return r.width > 0 && r.height > 0 && style(b).visibility !== "hidden";
          })
          .filter((b) => {
            let container = b.parentElement;
            while (container && style(container).display === "contents") container = container.parentElement;
            const r = box(b);
            const c = box(container);
            return (
              r.width > c.width + 0.5 ||
              r.left < c.left - 0.5 ||
              r.right > c.right + 0.5 ||
              r.right > innerWidth + 0.5 ||
              b.scrollWidth > b.clientWidth + 1
            );
          })
          .map((b) => `${b.textContent.trim().slice(0, 60)} (${Math.round(box(b).width)} px)`),
        pageText: document.querySelector("main")?.textContent ?? "",
        trayText: tray?.textContent ?? "",
      };
    });
    const name = `${scene}-${theme}-${width}${card ? "-card" : ""}`;
    await page.screenshot({ path: join(output, `${name}.png`), fullPage: false });
    results.push({ name, ...facts });
    assert.ok(facts.overflow <= 1, `${name}: no horizontal overflow`);
    assert.deepEqual(facts.clipped, [], `${name}: every button shows its whole label`);
    assert.deepEqual(facts.oversized, [], `${name}: no button is wider than its container`);
    if (scene.endsWith("-long-labels"))
      assert.match(
        facts.pageText,
        /Ship to Storefront checkout and pricing pages for the spring catalogue relaunch release\/2027-spring-catalogue-checkout-pricing-and-localisation/,
        `${name}: the whole label, branch included`,
      );
    assert.equal(facts.cardTeam, 0, `${name}: nothing Team in the context card`);
    if (scene.startsWith("tray")) {
      assert.equal(facts.trays, 1, `${name}: exactly one tray`);
      assert.equal(facts.strips, 0, `${name}: no strip in the chief's home`);
      assert.ok(facts.tray.width <= 720.5, `${name}: tray within the 720 px column`);
      assert.equal(facts.tray.radius, "10px");
      assert.ok(facts.tray.rows <= 3, `${name}: at most three rows`);
      // 10 + 16 + 10: one line (a recommendation may wrap to a second on a phone).
      if (width > 800 && scene !== "tray-long-labels-folded") assert.equal(facts.head.height, 36, `${name}: 36 px header`);
      assert.equal(facts.head.padding, "10px 14px");
      if (facts.row) {
        assert.equal(facts.row.padding, "12px 14px");
        assert.equal(facts.row.title, "13px/18px 500");
        assert.equal(facts.row.face, 20);
        if (width > 800) {
          // 26 px primary, 28 px secondary; a long label wraps, 16 px a line, never cut.
          const [, height] = /^12px\/16px 5px 12px r6px h(\d+)$/.exec(facts.row.button) ?? [];
          assert.ok(height && [26, 28].some((one) => (Number(height) - one) % 16 === 0 && Number(height) >= one), `${name}: 26 px primary, 28 px secondary, +16 px a wrapped line (${facts.row.button})`);
        }
        else assert.match(facts.row.button, /^13px\/16px 8px 14px r6px h(3[6-9]|[4-9]\d)$/, `${name}: phone targets at least 36 px`);
      }
      if (theme === "dark") {
        assert.equal(facts.tray.background, "rgb(24, 24, 24)");
        assert.equal(facts.tray.border, "rgb(49, 49, 49)");
      }
      if (scene === "tray-many") assert.ok(facts.tray.showAll, "Show all after three");
      if (scene === "tray-folded" || scene === "tray-calm" || scene === "tray-long-labels-folded")
        assert.equal(facts.tray.rows, 0, `${name}: folded`);
      if (scene === "tray-long-labels-folded") {
        // A long recommended label: the summary shows two lines at most, the tray stays short.
        assert.ok(facts.tray.height <= 64, `${name}: folded tray ${facts.tray.height} px, at most 64`);
        assert.ok(facts.tray.hintLines <= 2, `${name}: ${facts.tray.hintLines} lines, at most two`);
        assert.match(
          facts.tray.title,
          /Web app lead recommends: Ship to Storefront checkout and pricing pages for the spring catalogue relaunch release\/2027-spring-catalogue-checkout-pricing-and-localisation because/,
          `${name}: the whole summary is the tooltip`,
        );
      }
      if (scene === "tray-calm") assert.match(facts.trayText, /7 things could use you· Nora recommends: Ship to Web app main/);
      if (scene === "tray-calm-open") assert.doesNotMatch(facts.trayText, /auto-ship check fix/, `${name}: shipped work left the tray`);
      if (scene === "tray-long-labels")
        assert.match(
          facts.trayText,
          /Ship to Storefront checkout and pricing pages for the spring catalogue relaunch release\/2027-spring-catalogue-checkout-pricing-and-localisation/,
          `${name}: the whole label, branch included`,
        );
      // The steps that replace a typed approval (SPEC §5.10, §5.11).
      const says = {
        "tray-reconfirm": /Confirm again in bb/,
        "tray-ship-confirm": /Fix the checkout total rounding · 3 commits onto main · head 3f9c2e1/,
        "tray-ship-held": /Shipping in 18 s[\s\S]*Merging in 18 s|Merging in 18 s[\s\S]*Shipping in 18 s/,
        "tray-ship-failed": /failed 09:00: its commits conflict with the latest main/,
      }[scene];
      if (says) assert.match(facts.trayText, says, `${name}: shows its step`);
      if (scene === "tray-reconfirm") assert.doesNotMatch(facts.trayText, /Sending in/, `${name}: no countdown without a consent record`);
    }
    if (scene === "strip") {
      assert.equal(facts.trays, 0, `${name}: a blocked chat never shows the global tray`);
      assert.equal(facts.strips, 1);
      if (width > 800) {
        assert.equal(facts.strip.rowHeight, 36, `${name}: 36 px strip`);
        assert.equal(facts.strip.button, 22, `${name}: small 22 px buttons`);
      }
      assert.equal(facts.strip.radius, "8px");
      assert.ok(facts.strip.visibleButtons, `${name}: buttons stay inside the strip, on screen`);
    }
    if (facts.composerVisible !== null)
      assert.ok(facts.composerVisible, `${name}: composer stays visible and usable`);
  }
  assert.deepEqual(errors, [], "no page errors");
} finally {
  await browser.close();
}
writeFileSync(join(output, "results.json"), JSON.stringify(results, null, 2));
console.log(`Checked ${results.length} captures in ${output}`);
