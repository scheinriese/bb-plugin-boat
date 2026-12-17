// Static preview of the actual queued-start card, with fictional local data.
// Does not connect to bb or any provider.
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
const dir = mkdtempSync(join(process.cwd(), "node_modules/.quota-preview-"));
const shim = resolve("test/fixtures/quota-preview-sdk.tsx");
await build({ entryPoints: ["test/fixtures/quota-preview.tsx"], outfile: join(dir, "render.mjs"), bundle: true, jsx: "automatic", platform: "node", format: "esm", packages: "external", loader: { ".css": "empty" }, logLevel: "silent",
  plugins: [{ name: "queue-fixture", setup(builder) { builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, args => args.importer === shim ? { path: args.path, external: true } : { path: shim }); } }],
});
const { renderQueue } = await import(pathToFileURL(join(dir, "render.mjs")).href);
const port = Number(process.env.PORT ?? 4186);
createServer((req, res) => {
  if (req.url === "/app.css") { res.setHeader("Content-Type", "text/css"); res.end(readFileSync("dist/app.css")); return; }
  if (req.url !== "/") { res.writeHead(404); res.end(); return; }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html><html lang="en" class="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Queued usage · Harbormaster preview</title><link rel="stylesheet" href="/app.css"><style>body{margin:0;background:#161616;color:#ededed;font:13px/1.6 system-ui;--border:#333;--card:#1b1b1b;--muted-foreground:#999;--boat-heading:#ededed;--boat-label:#ddd}main{max-width:760px;margin:40px auto;padding:0 24px}h1{font-size:22px}p{color:#aaa}section{margin-top:24px}button{pointer-events:none}</style><body data-bb-plugin="boat"><main><h1>Waiting for confirmed usage</h1><p>Actual queue card with fictional sample data. This task requests Claude explicitly; flexible tasks use Codex while it has room. Static preview; actions are disabled.</p>${renderQueue(false)}</main></body></html>`);
}).listen(port, "0.0.0.0", () => console.log(`Quota preview listening on 0.0.0.0:${port}`));
