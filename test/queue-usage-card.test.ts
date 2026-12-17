import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
const dir = mkdtempSync(join(process.cwd(), "node_modules/.quota-preview-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const shim = resolve("test/fixtures/quota-preview-sdk.tsx");
await build({ entryPoints: ["test/fixtures/quota-preview.tsx"], outfile: join(dir, "render.mjs"), bundle: true, jsx: "automatic", platform: "node", format: "esm", packages: "external", loader: { ".css": "empty" }, logLevel: "silent",
  plugins: [{ name: "queue-fixture", setup(builder) { builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, args => args.importer === shim ? { path: args.path, external: true } : { path: shim }); } }],
});
const { renderQueue } = await import(pathToFileURL(join(dir, "render.mjs")).href);
test("the queue card explains unknown usage while Codex has room, without a reset promise", () => {
  const html = renderQueue(false);
  assert.match(html, /Waiting to start/);
  assert.match(html, /Codex 10%/);
  assert.match(html, /Claude: usage unknown.*rate-limiting.*12:40 UTC, too old/);
  assert.doesNotMatch(html, /Waiting for a reset|starts .*reset|waiting for usage to reset/);
});
test("the queue card still labels a confirmed limit wait as a reset", () => {
  assert.match(renderQueue(true), /Waiting for a reset/);
});
test("a request another start may have done asks the owner instead of offering a start", () => {
  const html = renderQueue(false, { linkedTaskId: "t_codex01", message: "Maybe the same work as t_codex01 on Codex. It won't start until you choose." });
  assert.match(html, /Maybe the same work as t_codex01 on Codex\. It won(’|'|&#x27;)t start until you choose\./);
  assert.match(html, /waiting for your choice/);
  assert.match(html, /Open task/);
  assert.match(html, /Same work, cancel/);
  assert.match(html, /Different work, keep queued/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>Start now on paid usage…/);
});
test("a request started as another task says so on its card", () => {
  const html = renderQueue(false, { state: "started", taskId: "t_codex01", startedElsewhere: true, message: "Started as t_codex01 on Codex." });
  assert.match(html, /Started as t_codex01 on Codex\./);
  assert.match(html, /Open task/);
  assert.doesNotMatch(html, /Follow the task for progress|Same work, cancel/);
});
