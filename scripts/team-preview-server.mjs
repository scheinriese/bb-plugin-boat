// Read-only component preview; never connects to the live bb or cloud providers.
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
const dir = mkdtempSync(join(process.cwd(), ".team-preview-"));
const shim = resolve("test/fixtures/team-preview-sdk.tsx");
await build({
  entryPoints: ["scripts/team-preview.tsx"],
  outfile: join(dir, "render.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  loader: { ".css": "empty" },
  logLevel: "silent",
  plugins: [
    {
      name: "preview-host",
      setup(builder) {
        builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, (args) =>
          args.importer === shim
            ? { path: args.path, external: true }
            : { path: shim },
        );
      },
    },
  ],
});
await build({
  entryPoints: ["scripts/team-merge-preview.tsx"], outfile: join(dir, "merge-preview.js"),
  bundle: true, platform: "browser", format: "esm", loader: { ".css": "empty" }, logLevel: "silent",
  plugins: [{ name: "merge-demo-host", setup(builder) {
    builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, (args) =>
      args.importer === shim ? undefined : { path: resolve("test/fixtures/team-merge-preview-sdk.tsx") });
  } }],
});
const { renderScene, TEAM_PREVIEW_SCENES, heldFixture, shipReadFixture, taskAsksFixture, cleanupFixture } = await import(
  pathToFileURL(join(dir, "render.mjs")).href
);
await build({
  entryPoints: ["scripts/ask-nora-preview.tsx"], outfile: join(dir, "ask-nora.js"), bundle: true, format: "esm", jsx: "automatic",
  loader: { ".css": "empty" }, logLevel: "silent",
  plugins: [{ name: "interactive-fixture", setup(builder) {
    builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, () => ({ path: resolve("test/fixtures/ask-nora-sdk.tsx") }));
  } }],
});
const clientShim = resolve("scripts/team-held-preview-sdk.tsx");
await build({
  entryPoints: ["scripts/team-held-preview-client.tsx"], outfile: join(dir, "held.js"),
  bundle: true, platform: "browser", format: "esm", jsx: "automatic",
  loader: { ".css": "empty" }, logLevel: "silent",
  plugins: [{ name: "fictional-host", setup(builder) {
    builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, () => ({ path: clientShim }));
  } }],
});
const fixtures = new Map();
let sequence = 0;
const port = Number(process.env.PORT ?? 4174);
const host = process.env.HOST ?? "127.0.0.1";
createServer(async (req, res) => {
  const url = new URL(req.url, "http://preview.invalid");
  if (url.pathname === "/ask-nora.js") {
    res.setHeader("Content-Type", "text/javascript");
    res.end(readFileSync(join(dir, "ask-nora.js")));
    return;
  }
  if (url.pathname === "/merge-preview.js") {
    res.setHeader("Content-Type", "text/javascript");
    res.end(readFileSync(join(dir, "merge-preview.js")));
    return;
  }
  if (url.pathname === "/held.js") {
    res.setHeader("Content-Type", "text/javascript");
    res.end(readFileSync(join(dir, "held.js"))); return;
  }
  if (url.pathname.startsWith("/fixture/")) {
    res.setHeader("Content-Type", "application/json");
    try {
      const fixture = fixtures.get(url.searchParams.get("id"));
      if (!fixture) throw new Error("Fixture expired; reload the page");
      if (req.method === "POST") {
        let body = "";
        for await (const chunk of req) { body += chunk; if (body.length > 10_000) throw new Error("Request too large"); }
        const input = JSON.parse(body);
        res.end(JSON.stringify(url.pathname === "/fixture/advance" ? fixture.advance(input.ms) : fixture.mutate(input.method, input.input)));
      } else res.end(JSON.stringify(fixture.state()));
    } catch (error) { res.statusCode = 400; res.end(JSON.stringify({ error: error.message })); }
    return;
  }
  if (url.pathname === "/app.css") {
    res.setHeader("Content-Type", "text/css");
    res.end(readFileSync("dist/app.css"));
    return;
  }
  const scene = url.searchParams.get("scene") ?? "today";
  const theme = url.searchParams.get("theme") === "light" ? "light" : "dark";
  const card = url.searchParams.get("card") === "1";
  if (!TEAM_PREVIEW_SCENES.includes(scene)) {
    res.writeHead(404);
    res.end();
    return;
  }
  const fixture = scene === "tray-unreadable-ship" ? shipReadFixture() : scene === "tray-task-asks" ? taskAsksFixture() : scene === "tray-cleanup" ? cleanupFixture() : ["tray-held", "tray-cancelled", "tray-sent", "tray-send", "tray-send-crowded"].includes(scene) ? heldFixture(scene) : null;
  const fixtureId = String(++sequence);
  if (fixture) { fixtures.set(fixtureId, fixture); if (fixtures.size > 100) fixtures.delete(fixtures.keys().next().value); }
  try {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html lang="en" class="${theme === "dark" ? "dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Team · ${scene} · fixture preview</title><style>@layer theme,base,components,utilities;</style><link rel="stylesheet" href="/app.css"><style>
@layer base{button{background:transparent;color:inherit;border:0;padding:0;font:inherit}}:root{--background:#141414;--foreground:#ededed;--border:#292929;--card:#1b1b1b;--accent:#242424;--muted-foreground:#8a8a8a;--primary:#e6e6e6;--primary-foreground:#151515;--secondary:#262626;--radius:.5rem;--spacing:.25rem}*{box-sizing:border-box}body{margin:0;font-family:Inter,system-ui,sans-serif;background:#141414;color:#ededed;font-size:13px}button{cursor:pointer;font:inherit}h1,h2,h3,p{margin:0}a{color:#79a9db}.preview-shell{display:flex;min-height:100vh}.preview-sidebar{width:320px;flex-shrink:0;background:#1b1b1b;border-right:1px solid #2a2a2a;padding:48px 10px 20px}.preview-sidebar>p,.preview-sidebar>div>p{display:flex;align-items:center;gap:10px;color:#b6b6b6;padding:9px 10px}.preview-sidebar hr{border:0;border-top:1px solid #2a2a2a;margin:18px 0}.preview-sidebar small{display:block;color:#8a8a8a;margin:8px 0 10px 35px}.preview-nora{background:#262626;border:1px solid #333;border-radius:10px;display:flex;gap:10px;padding:12px 10px;margin-bottom:12px;align-items:center}.preview-nora>.team-avatar{width:42px;height:42px}.preview-nora>span:nth-child(2){min-width:0;flex:1;color:#9f9f9f}.preview-nora small{margin:4px 0 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12px}.preview-nora b{color:#eee;font-weight:500}.preview-nora strong{background:#f0b135;color:#151515;border-radius:12px;min-width:22px;text-align:center}.preview-active{background:#303030;border-radius:6px}.preview-caption{margin-top:60px;font-size:11px;line-height:1.6}.preview-shell>main{flex:1;min-width:0}.preview-chat{max-width:880px;padding:24px 28px;margin:auto;min-height:100vh;display:flex;flex-direction:column}.preview-chat>h1{font-size:16px;border-bottom:1px solid #292929;padding-bottom:20px}.preview-message{display:flex;gap:15px;margin:60px 15px;line-height:1.8}.preview-message>.team-avatar{flex-shrink:0;width:28px;height:28px}.preview-composer{margin-top:auto;padding:0 0 28px}.preview-input{margin-top:8px;border:1px solid #333;border-radius:10px;height:110px;padding:18px;color:#777;background:#1c1c1c}.team-page{height:100vh}.team-settings{display:none}@media(max-width:800px){.preview-sidebar{display:none}}
.preview-chat-pane{display:flex;min-height:100vh}.preview-chat-pane>.preview-chat{flex:1;min-width:0;max-width:none;padding:0 24px}.preview-chat>h1{font-size:13px;font-weight:400;color:#c1c1c1;padding:14px 0;margin:0 -24px;padding-left:16px;border-bottom:1px solid #242424}.preview-transcript{flex:1;max-width:720px;width:100%;margin:0 auto}.preview-composer{max-width:720px;width:100%;margin:auto auto 0;padding-bottom:24px}.preview-banner-slot{margin-bottom:8px}.preview-input{margin-top:0;height:96px;border-radius:12px;border:1px solid #313131;background:#1c1c1c;padding:16px;color:#8a8a8a}.preview-context-card{width:280px;flex-shrink:0;margin:56px 16px 0 0;align-self:flex-start;border:1px solid #2a2a2a;border-radius:10px;background:#1b1b1b;padding:12px 14px;color:#a8a8a8;font-size:12px;line-height:22px}.preview-card-title{color:#ededed;font-weight:500}.preview-card-note{margin-top:8px;color:#8a8a8a}
html:not(.dark){--background:#ffffff;--foreground:#262626;--border:#dfdfdf;--card:#fafafa;--accent:#ededed;--muted-foreground:#707070;--primary:#262626;--primary-foreground:#ffffff;--secondary:#ededed}html:not(.dark) body{background:#fff;color:#262626}html:not(.dark) .preview-sidebar{background:#fafafa;border-color:#e9e9e9}html:not(.dark) .preview-sidebar>p,html:not(.dark) .preview-sidebar>div>p{color:#333}html:not(.dark) .preview-nora{background:#ededed;border-color:#dfdfdf}html:not(.dark) .preview-nora b{color:#262626}html:not(.dark) .preview-chat>h1{color:#333;border-color:#e9e9e9}html:not(.dark) .preview-input{background:#fff;border-color:#dfdfdf;color:#707070}html:not(.dark) .preview-context-card{background:#fafafa;border-color:#e9e9e9;color:#525252}html:not(.dark) .preview-card-title{color:#262626}html:not(.dark) .preview-active{background:#ededed}
@layer base{.preview-delivery fieldset{border:0;margin:0;padding:0;min-width:0}.preview-delivery ul{list-style:none;margin:0;padding:0}}.preview-delivery{min-height:100vh;padding:32px 24px}.preview-delivery>.boat-projects{max-width:560px;margin:0 auto;display:flex;flex-direction:column;gap:14px}.preview-delivery h1{font-size:15px;font-weight:600}.preview-delivery-path{font-size:12px;color:var(--muted-foreground)}.preview-delivery .preview-caption{margin-top:24px;font-size:11px;color:var(--muted-foreground)}
@media(max-width:800px){.preview-context-card{display:none}.preview-delivery{padding:20px 12px}.preview-chat-pane>.preview-chat{padding:0 12px}.preview-chat>h1{margin:0 -12px}}
</style></head><body data-bb-plugin="boat" data-fixture="${fixtureId}">${renderScene(scene, card, fixture?.state())}${scene === "ask-nora" ? '<script type="module" src="/ask-nora.js"></script>' : ""}${fixture ? '<script type="module" src="/held.js"></script>' : ""}</body></html>`);
  } catch (error) {
    res.writeHead(500);
    res.end(String(error));
  }
}).listen(port, host, () =>
  console.log(`Team fixture preview on ${host}:${port}`),
);
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
