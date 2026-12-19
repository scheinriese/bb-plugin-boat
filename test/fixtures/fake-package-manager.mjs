#!/usr/bin/env node
// A fake package manager for the dependency install before a ship's checks
// (test/dependency-install.test.ts): `fake-package-manager.mjs <pnpm|npm|yarn|bun|corepack> <args…>`,
// run through a small wrapper named after the manager. No network: an install
// "fetches" every dependency package.json names (the root's and each workspace
// member's), if its lockfile names them too, into node_modules/<name>/index.js;
// one the lockfile doesn't name fails as that manager's frozen install does, and
// so does a workspace member (a folder with a package.json that a `<dir>/*` glob
// of package.json's workspaces or pnpm-workspace.yaml's packages matches) the
// lockfile doesn't name, but for Yarn 1's, which doesn't list them. Every call is logged to FAKE_PM_LOG
// ("<manager> <args>"). `corepack <manager> <args>` runs as that manager.
// `npm` with anything but `ci` is the real npm (FAKE_REAL_NPM), so the checks
// still run with `npm run`. FAKE_PM picks a failure: network (the registry
// can't be reached), login (the registry refuses, with a password and a token
// in its output), touch (the install rewrites the lockfile), litter (it leaves
// a file git doesn't ignore).
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

let [name, ...args] = process.argv.slice(2);
if (process.env.FAKE_PM_LOG) appendFileSync(process.env.FAKE_PM_LOG, `${[name, ...args].join(" ")}\n`);
if (name === "corepack") [name, ...args] = args;
if (name === "npm" && args[0] !== "ci") {
  const real = spawnSync(process.env.FAKE_REAL_NPM ?? "npm", args, { stdio: "inherit" });
  process.exit(real.status ?? 1);
}
const fail = (lines) => {
  process.stderr.write(`${lines.join("\n")}\n`);
  process.exit(1);
};
const mode = process.env.FAKE_PM ?? "";
if (mode === "network") fail([`${name} error code ENOTFOUND`, `${name} error network request to https://registry.npmjs.org/thumbhash failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org`]);
if (mode === "login") {
  const secret = process.env.FAKE_PM_SECRET ?? "";
  fail([
    `GET https://ci-user:${secret}@registry.example.com/thumbhash: 401 Unauthorized`,
    `//registry.example.com/:_authToken=${secret}`,
    `${name} error code E401`,
  ]);
}
const LOCKFILES = { pnpm: ["pnpm-lock.yaml"], npm: ["npm-shrinkwrap.json", "package-lock.json"], yarn: ["yarn.lock"], bun: ["bun.lock", "bun.lockb"] };
const lockfile = (LOCKFILES[name] ?? []).find((file) => existsSync(file));
const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const globs = [
  ...(Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages ?? []),
  ...(existsSync("pnpm-workspace.yaml") ? [...readFileSync("pnpm-workspace.yaml", "utf8").matchAll(/^\s*-\s*['"]?([^'"\n]+?)['"]?\s*$/gm)].map((match) => match[1]) : []),
];
const members = globs
  .filter((glob) => /^[\w.-]+\/\*$/.test(glob))
  .flatMap((glob) => {
    const dir = glob.slice(0, -2);
    return existsSync(dir) ? readdirSync(dir).filter((name) => existsSync(join(dir, name, "package.json"))).map((name) => `${dir}/${name}`) : [];
  });
const manifests = [manifest, ...members.map((member) => JSON.parse(readFileSync(join(member, "package.json"), "utf8")))];
const deps = [...new Set(manifests.flatMap((each) => Object.keys({ ...each.dependencies, ...each.devDependencies })))];
const locked = lockfile ? readFileSync(lockfile, "utf8") : "";
const yarn1 = name === "yarn" && !/^__metadata:/m.test(locked);
const missing = [...deps.filter((dep) => !locked.includes(dep)), ...(yarn1 ? [] : members.filter((member) => !locked.includes(member)))];
if (missing.length > 0) {
  fail(
    {
      pnpm: [
        ` ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date with <ROOT>/package.json`,
        "",
        "Note that in CI environments this setting is true by default. If you still need to run install in such cases, use \"pnpm install --no-frozen-lockfile\"",
        "",
        "    Failure reason:",
        `    specifiers in the lockfile ({}) don't match specs in package.json ({"${missing[0]}":"^0.1.1"})`,
      ],
      npm: [
        "npm error code EUSAGE",
        "npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync. Please update your lock file with `npm install` before continuing.",
        `npm error Missing: ${missing[0]}@0.1.1 from lock file`,
        "npm error A complete log of this run can be found in: /tmp/npm-cache/_logs/debug-0.log",
      ],
      yarn: args.includes("--immutable")
        ? ["➤ YN0028: │ The lockfile would have been modified by this install, which is explicitly forbidden.", "➤ YN0000: └ Completed", "➤ YN0000: · Failed with errors in 0s 12ms"]
        : ["error Your lockfile needs to be updated, but yarn was run with `--frozen-lockfile`."],
      bun: ["error: lockfile had changes, but lockfile is frozen"],
    }[name] ?? [`${name}: lockfile out of date`],
  );
}
mkdirSync("node_modules", { recursive: true });
for (const dep of deps) {
  mkdirSync(join("node_modules", dep), { recursive: true });
  writeFileSync(join("node_modules", dep, "index.js"), `module.exports = ${JSON.stringify(dep)};\n`);
}
if (mode === "touch" && lockfile) writeFileSync(lockfile, `${locked}\n# rewritten by the install\n`);
if (mode === "litter") writeFileSync("install-state.txt", "left behind\n");
process.stdout.write(`installed ${deps.length} packages\n`);
