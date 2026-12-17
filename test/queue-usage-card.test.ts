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
