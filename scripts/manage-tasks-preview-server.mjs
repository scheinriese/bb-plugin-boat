// Serves the real task strip, ⋯ menu entries and Manage tasks dialog with fake
// chats and tasks (scripts/manage-tasks-preview.tsx); no live bb or provider
// calls. Build the plugin first to supply dist/app.css (bb plugin build .).
//   node scripts/manage-tasks-preview-server.mjs --port 4610
// Pages: /?scene=strip|menu|dialog&thread=plain|chief&theme=dark|light
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { build } from "esbuild";
const require = createRequire(import.meta.url);
const shim = resolve("scripts/manage-tasks-preview-sdk.tsx");
const result = await build({
  entryPoints: ["scripts/manage-tasks-preview.tsx"], bundle: true, jsx: "automatic", outfile: "preview.js",
  platform: "browser", format: "esm", write: false, logLevel: "silent",
  plugins: [{ name: "fake-preview-host", setup(build) {
    build.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, (args) => ({ path: args.importer === shim ? require.resolve("@get-bb/plugin-sdk/app") : shim }));
  } }],
});
const javascript = result.outputFiles.find((file) => file.path.endsWith(".js")) ?? result.outputFiles[0];
const arg = (name, fallback) => { const index = process.argv.indexOf(name); return index < 0 ? fallback : process.argv[index + 1]; };
const port = Number(arg("--port", "4610")), host = arg("--host", "0.0.0.0");

// bb's theme tokens and base reset (the host supplies both), light and dark, and a stand-in chat pane.
const tokens = {
  light: "--background:#fff;--foreground:#0a0a0a;--card:#fff;--popover:#fff;--popover-foreground:#0a0a0a;--muted:#f5f5f5;--muted-foreground:#737373;--subtle-foreground:#a3a3a3;--text-dimmed:#a3a3a3;--border:#e5e5e5;--input:#e5e5e5;--ring:#a3a3a3;--primary:#171717;--primary-foreground:#fafafa;--secondary:#f5f5f5;--secondary-foreground:#171717;--accent:#f5f5f5;--accent-foreground:#171717;--destructive:#dc2626;--warning:#d97706;--warning-text:#b45309;--success:#16a34a;--state-hover:rgba(0,0,0,.05);--state-active:rgba(0,0,0,.08);--surface-recessed:#fafafa;--bubble:#f4f4f4;--frame:#d4d4d4;color-scheme:light",
  dark: "--background:#141414;--foreground:#ededed;--card:#181818;--popover:#1c1c1c;--popover-foreground:#ededed;--muted:#262626;--muted-foreground:#8a8a8a;--subtle-foreground:#6e6e6e;--text-dimmed:#6e6e6e;--border:#2a2a2a;--input:#333;--ring:#666;--primary:#ededed;--primary-foreground:#171717;--secondary:#262626;--secondary-foreground:#ededed;--accent:#262626;--accent-foreground:#ededed;--destructive:#ef4444;--warning:#f0b135;--warning-text:#f0b135;--success:#5bd08a;--state-hover:rgba(255,255,255,.06);--state-active:rgba(255,255,255,.09);--surface-recessed:#101010;--bubble:#232323;--frame:#000;color-scheme:dark",
};
const css = (theme) => `@layer theme,base,components,utilities;
:root{${tokens[theme]};--radius:.5rem;--font-sans:Inter,ui-sans-serif,system-ui,sans-serif;--default-font-family:var(--font-sans)}
@layer base{*,::before,::after{box-sizing:border-box;border:0 solid;margin:0;padding:0}button,a,input,select,textarea{font:inherit;color:inherit;background:transparent}button{cursor:pointer}ul,ol{list-style:none}svg{display:block}}
html,body{margin:0;height:100%;background:var(--background);color:var(--foreground);font:14px/20px var(--font-sans);-webkit-font-smoothing:antialiased}
#root{height:100%}
.mtp-pane{position:relative;height:100%;display:flex;flex-direction:column;max-width:860px;margin:0 auto}
.mtp-header{position:relative;height:48px;flex:none;display:flex;align-items:center;gap:8px;padding:0 16px;border-bottom:1px solid var(--border);font-size:13px}
.mtp-title{font-weight:500}.mtp-more{display:grid;place-items:center;width:28px;height:28px;border-radius:6px;color:var(--muted-foreground)}.mtp-more.on{background:var(--state-hover);color:var(--foreground)}
.mtp-messages{flex:1;overflow:hidden;display:flex;flex-direction:column;justify-content:flex-end;gap:14px;padding:16px 24px 10px;line-height:22px}
.mtp-bubble{align-self:flex-end;max-width:80%;background:var(--bubble);padding:9px 14px;border-radius:14px}.mtp-meta{color:var(--subtle-foreground);font-size:13px;margin-bottom:6px}
.mtp-dock{flex:none;display:flex;flex-direction:column;gap:8px;padding:0 16px 16px}
.mtp-context{border:1px solid var(--border);border-radius:10px;background:var(--card);padding:4px 6px}
.mtp-context-row{display:flex;align-items:center;gap:8px;min-height:28px}.mtp-context-details{border-top:1px solid var(--border);margin-top:4px}
.mtp-composer{border:1px solid var(--border);border-radius:12px;background:var(--card);padding:10px 12px 8px}
.mtp-placeholder{color:var(--subtle-foreground);height:38px}.mtp-bar{display:flex;align-items:center;gap:10px;color:var(--muted-foreground);font-size:13px}
.mtp-send{margin-left:auto;width:30px;height:30px;border-radius:8px;background:var(--muted);display:grid;place-items:center}
.mtp-menu{position:absolute;z-index:20;left:110px;top:40px;width:270px;background:var(--popover);border:1px solid var(--border);border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.18);padding:4px;font-size:13px}
.mtp-item{display:flex;align-items:center;gap:8px;height:32px;padding:0 8px;border-radius:6px}.mtp-item svg{color:var(--muted-foreground)}.mtp-item.plugin{background:var(--state-hover)}
.mtp-sep{height:1px;background:var(--border);margin:4px 2px}.mtp-group{color:var(--muted-foreground);font-size:11px;padding:6px 8px 2px}
@media(max-width:600px){.mtp-messages{padding:14px 14px 10px;font-size:15px}.mtp-dock{padding:0 10px 14px}.mtp-menu{left:10px;right:10px;width:auto;font-size:15px}.mtp-item{height:42px}}`;
const html = (theme) => `<!doctype html><html lang="en" class="${theme === "dark" ? "dark" : ""}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Manage tasks from this chat · fake component preview</title><link rel="icon" href="data:,"><style>${css(theme)}</style><link rel="stylesheet" href="/app.css"></head><body data-bb-plugin="boat"><div id="root"></div><script type="module" src="/preview.js"></script></body></html>`;
createServer((request, response) => {
  const url = new URL(request.url, "http://preview.invalid");
  if (url.pathname === "/preview.js") { response.setHeader("Content-Type", "text/javascript"); response.end(javascript.contents); }
  else if (url.pathname === "/app.css") { response.setHeader("Content-Type", "text/css"); response.end(readFileSync("dist/app.css")); }
  else if (url.pathname === "/") { response.setHeader("Content-Type", "text/html; charset=utf-8"); response.end(html(url.searchParams.get("theme") === "light" ? "light" : "dark")); }
  else { response.writeHead(404); response.end(); }
}).listen(port, host, () => console.log(`Manage tasks preview listening on ${host}:${port}`));
