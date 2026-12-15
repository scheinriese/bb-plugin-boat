// Layout sweep of Team Today's Your move (fictional fixture data only).
// Loads Today and the long-option scene at every width from 360 to 1700 px in
// 10 px steps and fails when, in any Your move row:
// - a button covers any of the row's text (title, "· due", meta line, notes),
// - a shortened title is narrower than 120 px,
// - a button runs past the window's edge,
// or when the page scrolls sideways or the Team tabs don't fit. Install Playwright outside this
// repository, start the fixture preview, then:
// node scripts/team-your-move-sweep.mjs <playwright-package-dir> [base-url]
import { createRequire } from "node:module";
import { resolve } from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require(resolve(process.argv[2]));
const base = process.argv[3] ?? "http://127.0.0.1:4174";
const MIN_TITLE = 120;

function measure(minTitle) {
  const hit = (a, b) =>
    a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
  const clip = (r, c) => ({
    left: Math.max(r.left, c.left), right: Math.min(r.right, c.right),
    top: Math.max(r.top, c.top), bottom: Math.min(r.bottom, c.bottom),
  });
  // What a text node actually shows: its line boxes, cut by any ancestor in
  // the row that hides overflow (a shortened title's hidden tail doesn't count).
  const shownText = (node, row) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    let rects = [...range.getClientRects()].map((r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom }));
    for (let el = node.parentElement; el; el = el.parentElement) {
      if (getComputedStyle(el).overflowX !== "visible") rects = rects.map((r) => clip(r, el.getBoundingClientRect()));
      if (el === row) break;
    }
    return rects.filter((r) => r.right - r.left > 1 && r.bottom - r.top > 1);
  };
  const width = document.documentElement.clientWidth;
  const problems = [];
  const rows = [...document.querySelectorAll(".team-move article[data-move]")];
  for (const row of rows) {
    const name = (row.getAttribute("aria-label") ?? "").slice(0, 40);
    const buttons = [...row.querySelectorAll("button")].filter((b) => b.getBoundingClientRect().width > 0);
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    const texts = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode())
      if (node.textContent.trim() && !node.parentElement.closest("button"))
        texts.push(...shownText(node, row).map((rect) => ({ rect, text: node.textContent.trim().slice(0, 24) })));
    for (const button of buttons) {
      const b = button.getBoundingClientRect();
      const label = button.textContent.trim().slice(0, 24);
      for (const t of texts) if (hit(b, t.rect)) problems.push(`${name}: "${label}" covers "${t.text}"`);
      if (b.right > width + 0.5 || b.left < -0.5) problems.push(`${name}: "${label}" runs past the edge`);
    }
    const title = row.querySelector(".team-ask-title");
    if (title && title.scrollWidth > title.clientWidth + 1 && title.getBoundingClientRect().width < minTitle)
      problems.push(`${name}: title is ${Math.round(title.getBoundingClientRect().width)} px wide`);
  }
  const tabs = document.querySelector(".team-tabs");
  if (tabs && tabs.scrollWidth > tabs.clientWidth + 1) problems.push(`the tabs don't fit (${tabs.scrollWidth} > ${tabs.clientWidth})`);
  if (document.documentElement.scrollWidth > width) problems.push(`page scrolls sideways (${document.documentElement.scrollWidth} > ${width})`);
  return { rows: rows.length, problems };
}

const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN ?? "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox"],
});
const failures = [];
let checked = 0;
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const scene of ["today", "today-long-options"]) {
    for (let width = 360; width <= 1700; width += 10) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${base}/?scene=${scene}`, { waitUntil: "load" });
      await page.waitForSelector(".team-move article[data-move]");
      const { rows, problems } = await page.evaluate(measure, MIN_TITLE);
      checked++;
      if (!rows) problems.push("no Your move rows");
      for (const problem of problems) failures.push(`${scene} @ ${width}px: ${problem}`);
    }
  }
  for (const error of errors) failures.push(`page error: ${error}`);
} finally {
  await browser.close();
}
console.log(`Checked ${checked} layouts (360–1700 px, 10 px steps).`);
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else {
  console.log("No button covers text, no title under 120 px, nothing past the edge, the tabs fit.");
}
