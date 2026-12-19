// The dependency install before a ship's checks (src/auto-checks.ts DEPS): a
// sandbox's node_modules from an older snapshot never fails the checks. With
// real git and bash, and fake package managers (test/fixtures/fake-package-manager.mjs)
// so nothing touches the network: the lockfile picks the manager and its
// frozen command, the install runs every time (always, the default), only
// when what it reads changed since the sandbox's last one, as far as the
// plugin can tell (frozen, opt-in), or never (off), and one
// that fails or changes the checkout refuses the ship with that reason,
// never as a failing check.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import plugin from "../server.ts";
import {
  CHECKS_TIMEOUT_MS,
  DEFAULT_DEPENDENCY_INSTALL,
  checksScript,
  checksTimeoutMs,
  checkStates,
  DEPS,
  INSTALL_LIMIT_SECONDS,
  installText,
  parseChecks,
  redactSecrets,
  type CheckTarget,
  type DependencyInstall,
  type ProjectCheck,
} from "../src/auto-checks.ts";
import { normalizeProject } from "../src/projects.ts";
import { createTestHost } from "./fakes.ts";

const ENV: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") && name !== "XDG_STATE_HOME" && name !== "FAKE_PM")),
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
const FAKE = fileURLToPath(new URL("./fixtures/fake-package-manager.mjs", import.meta.url));
const REAL_NPM = execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim();
const MANAGERS = ["pnpm", "npm", "yarn", "bun", "corepack"];

/** A sandbox: fake package managers first on PATH (logging every call), and the sandbox user's own state folder. */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "boat-deps-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const name of MANAGERS) writeFileSync(join(bin, name), `#!/bin/sh\nexec node '${FAKE}' ${name} "$@"\n`, { mode: 0o755 });
  const log = join(dir, "calls");
  writeFileSync(log, "");
  const state = join(dir, "state");
  const env: NodeJS.ProcessEnv = { ...ENV, PATH: `${bin}:${process.env.PATH}`, XDG_STATE_HOME: state, FAKE_PM_LOG: log, FAKE_REAL_NPM: REAL_NPM };
  /** The package managers' install calls (npm's own `npm run` for the checks left out). */
  const installs = () => readFileSync(log, "utf8").split("\n").filter((line) => line !== "" && !line.startsWith("npm run"));
  const records = () => (existsSync(join(state, "harbormaster", "installs")) ? readdirSync(join(state, "harbormaster", "installs")) : []);
  return { dir, bin, env, installs, records, state };
}
type Box = ReturnType<typeof sandbox>;

/** A checkout of a repo that ignores node_modules, with these files committed. */
function checkout(box: Box, files: Record<string, string>, name = "web") {
  const path = join(box.dir, name);
  git(box.dir, "init", "--quiet", "-b", "main", path);
  writeFileSync(join(path, ".gitignore"), "node_modules/\n");
  return { path, head: commit(path, files) };
}
function commit(path: string, files: Record<string, string>): string {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), content);
  }
  git(path, "add", "-A");
  git(path, "commit", "--quiet", "--allow-empty", "-m", "Change");
  return git(path, "rev-parse", "HEAD");
}
/** A check that needs these packages installed. */
const needs = (...deps: string[]) => `node -e "${deps.map((dep) => `require('${dep}')`).join(";")}"`;
/** package.json with these dependencies; its test and build need them. */
const manifest = (deps: string[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ name: "acme-web", private: true, scripts: { test: needs(...deps), build: needs(...deps) }, dependencies: Object.fromEntries(deps.map((dep) => [dep, "^0.1.1"])), ...extra });
/** A pnpm lockfile that names these packages. */
const pnpmLock = (deps: string[]) => `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n${deps.map((dep) => `      ${dep}:\n        specifier: ^0.1.1\n`).join("")}`;
/** An npm lockfile that names these packages. */
const npmLock = (deps: string[]) => JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...Object.fromEntries(deps.map((dep) => [`node_modules/${dep}`, {}])) } });
/** A bun.lock (text, with the trailing commas bun writes) whose workspaces are the root and these members. */
const bunLock = (members: string[]) => `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "acme-web",
      "dependencies": {
        "left-pad": "^0.1.1",
      },
    },
${members.map((dir) => `    "${dir}": {\n      "name": "${dir.split("/").at(-1)}",\n    },\n`).join("")}  },
  "packages": {
    "left-pad": ["left-pad@0.1.1", "", {}, "sha512-0"],
  }
}
`;
/** A workspace member's package.json. */
const member = (name: string, deps: string[] = []) => JSON.stringify({ name, version: "1.0.0", dependencies: Object.fromEntries(deps.map((dep) => [dep, "^0.1.1"])) });

function run(box: Box, targets: CheckTarget[], options: { checks?: ProjectCheck[] | null; install?: DependencyInstall; env?: NodeJS.ProcessEnv } = {}) {
  const checks = options.checks ?? null;
  const result = spawnSync("bash", ["-c", checksScript(targets, checks, options.install)], { env: { ...box.env, ...options.env }, encoding: "utf8" });
  return { ...parseChecks(result.stdout, targets, result.status, checks), stdout: result.stdout, stderr: result.stderr };
}
/** A run in the frozen mode (opt-in): the install only when its key changed. */
const frozen = (box: Box, targets: CheckTarget[], options: Parameters<typeof run>[2] = {}) => run(box, targets, { install: "frozen", ...options });
const reasonOf = (outcome: { ok: boolean; reason?: string }) => (outcome.ok ? "ok" : outcome.reason!);
/** The audit's lines, an install's duration as N (it's the sandbox's wall clock). */
const states = (outcome: ReturnType<typeof run>) => checkStates(outcome.runs, outcome.installs).map(({ name, state }) => `${name}: ${state.replace(/\b(in|after) \d+ s\b/, "$1 N s")}`);

test("the repro, under the default: a snapshot's stale node_modules and a newer lockfile; the install runs, then test and build pass", () => {
  const box = sandbox();
  // The snapshot: installed at the older lockfile (one package).
  const web = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) });
  const first = run(box, [{ path: web.path, head: web.head }]);
  assert.equal(first.ok, true, reasonOf(first));
  assert.deepEqual(states(first), [
    "dependency install: ran pnpm install --frozen-lockfile (set to always) in N s",
    "test: pass (exit 0)",
    "typecheck: none",
    "build: pass (exit 0)",
  ]);
  assert.equal(box.records().length, 1, "the install that passed is recorded, outside the checkout");
  assert.equal(git(web.path, "status", "--porcelain", "--ignored=no"), "", "nothing in git");
  // The lockfile gained thumbhash since; node_modules is still the snapshot's.
  const head = commit(web.path, { "package.json": manifest(["left-pad", "thumbhash"]), "pnpm-lock.yaml": pnpmLock(["left-pad", "thumbhash"]) });
  assert.equal(existsSync(join(web.path, "node_modules", "thumbhash")), false);
  // Without the install (off, as before): test and build exit 1, and the ship is refused.
  const stale = run(box, [{ path: web.path, head }], { install: "off" });
  assert.match(reasonOf(stale), /^the checks the plugin ran failed: test exited 1, build exited 1$/);
  // With it (the default): it installs, and the checks pass.
  const fresh = run(box, [{ path: web.path, head }]);
  assert.equal(fresh.ok, true, reasonOf(fresh));
  assert.deepEqual(states(fresh), [
    "dependency install: ran pnpm install --frozen-lockfile (set to always) in N s",
    "test: pass (exit 0)",
    "typecheck: none",
    "build: pass (exit 0)",
  ]);
  assert.deepEqual(box.installs(), ["pnpm install --frozen-lockfile", "pnpm install --frozen-lockfile"]);
  // It ran in the verified checkout, after the checks of HEAD, and the checks still verified it after.
  assert.match(fresh.stdout, /^BOAT_CHECK_REQUIRED 0 test build\nBOAT_INSTALL 0 run always pnpm install --frozen-lockfile\nBOAT_INSTALL_DONE 0 0 \d+\nBOAT_CHECK 0 test 0$/m);
  // frozen gets there too, as the lockfile changed.
  const again = commit(web.path, { "package.json": manifest(["left-pad", "thumbhash", "nanoid"]), "pnpm-lock.yaml": pnpmLock(["left-pad", "thumbhash", "nanoid"]) });
  const viaKey = frozen(box, [{ path: web.path, head: again }]);
  assert.equal(viaKey.ok, true, reasonOf(viaKey));
  assert.equal(states(viaKey)[0], "dependency install: ran pnpm install --frozen-lockfile (lockfile changed) in N s");
});

test("the default is always: with no setting, every run installs, however little changed, and says how long it took, in the run's output, the audit's lines and the task's history", () => {
  assert.equal(DEFAULT_DEPENDENCY_INSTALL, "always");
  const box = sandbox();
  const web = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) });
  const targets = [{ path: web.path, head: web.head }];
  for (let i = 0; i < 3; i++) {
    const outcome = run(box, targets);
    assert.equal(outcome.ok, true, reasonOf(outcome));
    const install = outcome.installs?.[0];
    assert.equal(install?.state, "ran");
    assert.equal(install?.why, "always");
    assert.equal(typeof install?.seconds, "number");
    assert.match(outcome.stdout, /^BOAT_INSTALL 0 run always pnpm install --frozen-lockfile\nBOAT_INSTALL_DONE 0 0 (\d+)$/m);
    assert.equal(Number(/^BOAT_INSTALL_DONE 0 0 (\d+)$/m.exec(outcome.stdout)?.[1]), install?.seconds);
    assert.equal(states(outcome)[0], "dependency install: ran pnpm install --frozen-lockfile (set to always) in N s");
    assert.equal(installText(install!), `ran pnpm install --frozen-lockfile (set to always) in ${install?.seconds} s`);
  }
  assert.equal(box.installs().length, 3, "never skipped");
  // Even a commit that changed nothing it reads, and node_modules left as the last install left it.
  const docs = commit(web.path, { "README.md": "# Web\n" });
  assert.equal(run(box, [{ path: web.path, head: docs }]).installs?.[0]?.why, "always");
  assert.equal(box.installs().length, 4);
});

test("frozen: an unchanged lockfile skips the install, and says so; node_modules or the record gone installs again", () => {
  const box = sandbox();
  const web = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) });
  const targets = [{ path: web.path, head: web.head }];
  assert.equal(frozen(box, targets).ok, true);
  const again = frozen(box, targets);
  assert.equal(again.ok, true, reasonOf(again));
  assert.deepEqual(again.installs, [{ path: web.path, repo: null, state: "skipped", why: "unchanged", command: "pnpm install --frozen-lockfile", seconds: null, exitCode: null, detail: [] }]);
  assert.equal(states(again)[0], "dependency install: skipped (lockfile unchanged since the last install): pnpm install --frozen-lockfile");
  assert.equal(box.installs().length, 1, "it didn't run again");
  // The record is the lockfile's and package.json's (with packageManager and the command): package.json alone
  // changing installs, and says so; the same commit again doesn't.
  const described = commit(web.path, { "package.json": manifest(["left-pad"], { description: "Web app" }) });
  const manifestChanged = frozen(box, [{ path: web.path, head: described }]);
  assert.equal(states(manifestChanged)[0], "dependency install: ran pnpm install --frozen-lockfile (package.json or the package manager's settings changed) in N s");
  assert.equal(frozen(box, [{ path: web.path, head: described }]).installs?.[0]?.why, "unchanged");
  // A packageManager that pins another version does (through corepack, here).
  const pinned = commit(web.path, { "package.json": manifest(["left-pad"], { packageManager: "pnpm@9.12.0" }) });
  assert.deepEqual(frozen(box, [{ path: web.path, head: pinned }]).installs?.map((install) => `${install.why} ${install.command}`), ["manifest corepack pnpm install --frozen-lockfile"]);
  git(web.path, "reset", "--quiet", "--hard", web.head);
  assert.equal(frozen(box, targets).installs?.[0]?.why, "manifest");
  assert.equal(box.installs().length, 4);
  // node_modules gone: it installs.
  rmSync(join(web.path, "node_modules"), { recursive: true });
  assert.equal(frozen(box, targets).installs?.[0]?.why, "nomodules");
  // The record gone (a sandbox from a snapshot taken before this): it installs.
  rmSync(box.state, { recursive: true });
  assert.equal(frozen(box, targets).installs?.[0]?.why, "norecord");
  assert.equal(box.installs().length, 6);
  // A record is per checkout: another checkout of the same lockfile installs its own.
  const api = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) }, "api");
  mkdirSync(join(api.path, "node_modules"));
  assert.equal(frozen(box, [{ path: api.path, head: api.head }]).installs?.[0]?.why, "norecord");
});

test("frozen: package.json changed and the lockfile didn't: the install runs, and the ship is refused with its reason, never skipped", () => {
  const box = sandbox();
  const web = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) });
  assert.equal(frozen(box, [{ path: web.path, head: web.head }]).ok, true);
  // thumbhash added to package.json only: the lockfile is the same bytes, the installed node_modules the old ones.
  const head = commit(web.path, { "package.json": manifest(["left-pad", "thumbhash"]) });
  assert.equal(git(web.path, "diff", "--name-only", web.head, head), "package.json");
  const outcome = frozen(box, [{ path: web.path, head }]);
  assert.equal(reasonOf(outcome), "dependency install failed (pnpm install --frozen-lockfile): lockfile is out of date with package.json");
  assert.deepEqual(outcome.runs, [], "no check ran: never a test or build failure");
  assert.equal(states(outcome)[0], "dependency install: failed: pnpm install --frozen-lockfile (package.json or the package manager's settings changed) after N s: lockfile is out of date with package.json");
  assert.deepEqual(box.installs(), ["pnpm install --frozen-lockfile", "pnpm install --frozen-lockfile"]);
  // It stays refused (a failed install records nothing): the next run installs, and fails, again.
  assert.equal(reasonOf(frozen(box, [{ path: web.path, head }])), reasonOf(outcome));
  assert.equal(box.installs().length, 3);
});

test("frozen: every tracked package.json counts: a workspace member's, for each manager and however its glob reads, and one that isn't a member's; none outside the checkout", () => {
  const box = sandbox();
  writeFileSync(join(box.dir, "package.json"), member("outside"));
  const cases: { name: string; files: Record<string, string>; workspaces?: unknown }[] = [
    {
      name: "pnpm",
      files: {
        "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
        "pnpm-lock.yaml": `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      left-pad:\n        specifier: ^0.1.1\n\n  packages/ui:\n    dependencies:\n      left-pad:\n        specifier: ^0.1.1\n\npackages:\n\n  left-pad@0.1.1:\n    resolution: {}\n`,
      },
    },
    { name: "npm", files: { "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": { workspaces: ["packages/*"] }, "packages/ui": {}, "node_modules/ui": { resolved: "packages/ui", link: true }, "node_modules/left-pad": {} } }) } },
    { name: "yarn berry", files: { "yarn.lock": '__metadata:\n  version: 8\n\n"acme-web@workspace:.":\n  version: 0.0.0-use.local\n\n"left-pad@npm:^0.1.1":\n  version: 0.1.1\n\n"ui@workspace:^, ui@workspace:packages/ui":\n  version: 0.0.0-use.local\n' } },
    { name: "bun.lock", files: { "bun.lock": bunLock(["packages/ui"]) } },
    // A glob the plugin never reads: Yarn 1's braces.
    { name: "yarn 1, packages/{ui,api}", files: { "yarn.lock": '# yarn lockfile v1\n\n\nleft-pad@^0.1.1:\n  version "0.1.1"\n', "packages/api/package.json": member("api") }, workspaces: ["packages/{ui,api}"] },
    { name: "bun.lockb", files: { "bun.lockb": "binary left-pad packages/ui lockfile" }, workspaces: { packages: ["packages/*"] } },
  ];
  for (const { name, files, workspaces = ["packages/*"] } of cases) {
    const repo = checkout(box, { "package.json": manifest(["left-pad"], { workspaces }), "packages/ui/package.json": member("ui", ["left-pad"]), "fixtures/app/package.json": member("app"), ...files }, `workspace-${name.replace(/\W+/g, "-")}`);
    const targets = (head: string) => [{ path: repo.path, head }];
    const first = frozen(box, targets(repo.head));
    assert.equal(first.ok, true, `${name}: ${reasonOf(first)}`);
    // Only a member's package.json changed: it installs.
    const ui = commit(repo.path, { "packages/ui/package.json": member("ui") });
    assert.equal(frozen(box, targets(ui)).installs?.[0]?.why, "manifest", `${name}: packages/ui`);
    // A package.json outside the checkout changed: it doesn't.
    writeFileSync(join(box.dir, "package.json"), member("outside", [name]));
    assert.equal(frozen(box, targets(ui)).installs?.[0]?.why, "unchanged", `${name}: ../package.json`);
    // One that isn't a member's (a test fixture) changed: it installs once more, which never skips one it needed.
    const app = commit(repo.path, { "fixtures/app/package.json": member("app", ["thumbhash"]) });
    assert.equal(frozen(box, targets(app)).installs?.[0]?.why, "manifest", `${name}: fixtures/app`);
  }
  // In node_modules, even tracked (added past .gitignore): it doesn't count.
  const vendored = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) }, "vendored");
  const vendor = (deps: string[]) => {
    mkdirSync(join(vendored.path, "node_modules", "left-pad"), { recursive: true });
    writeFileSync(join(vendored.path, "node_modules", "left-pad", "package.json"), member("left-pad", deps));
    git(vendored.path, "add", "-f", "node_modules/left-pad/package.json");
    git(vendored.path, "commit", "--quiet", "-m", "Vendor");
    return git(vendored.path, "rev-parse", "HEAD");
  };
  const vendoredHead = vendor([]);
  const firstVendored = frozen(box, [{ path: vendored.path, head: vendoredHead }]);
  assert.equal(firstVendored.ok, true, reasonOf(firstVendored));
  assert.equal(frozen(box, [{ path: vendored.path, head: vendor(["thumbhash"]) }]).installs?.[0]?.why, "unchanged");
});

test("frozen: a workspace member added under an existing glob: the key changes, so the frozen install runs and refuses the ship as out of date (pnpm, bun.lock)", () => {
  const box = sandbox();
  const cases: { name: string; command: string; files: Record<string, string>; extra?: Record<string, unknown> }[] = [
    {
      name: "pnpm",
      command: "pnpm install --frozen-lockfile",
      files: {
        "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
        "pnpm-lock.yaml": `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      left-pad:\n        specifier: ^0.1.1\n\n  packages/ui: {}\n\npackages:\n\n  left-pad@0.1.1:\n    resolution: {}\n`,
      },
    },
    { name: "bun", command: "bun install --frozen-lockfile", files: { "bun.lock": bunLock(["packages/ui"]) }, extra: { workspaces: ["packages/*"] } },
  ];
  for (const { name, command, files, extra } of cases) {
    const repo = checkout(box, { "package.json": manifest(["left-pad"], extra), "packages/ui/package.json": member("ui"), ...files }, `added-${name}`);
    const first = frozen(box, [{ path: repo.path, head: repo.head }]);
    assert.equal(first.ok, true, `${name}: ${reasonOf(first)}`);
    const head = commit(repo.path, { "packages/new/package.json": member("new") });
    assert.equal(git(repo.path, "diff", "--name-only", repo.head, head), "packages/new/package.json");
    const outcome = frozen(box, [{ path: repo.path, head }]);
    assert.equal(reasonOf(outcome), `dependency install failed (${command}): lockfile is out of date with package.json`, name);
    assert.equal(outcome.installs?.[0]?.why, "manifest", name);
    assert.deepEqual(outcome.runs, [], `${name}: no check ran`);
  }
});

test("frozen: a link among the install's inputs, or one to a folder, has no key: it installs every run, whatever its target does, and records nothing", () => {
  const box = sandbox();
  mkdirSync(join(box.dir, "outside-ws"));
  writeFileSync(join(box.dir, "outside-ws", "package.json"), member("outside-ws"));
  writeFileSync(join(box.dir, "outside-pkg.json"), member("outside-pkg", ["left-pad"]));
  writeFileSync(join(box.dir, "outside-npmrc"), "fund=false\n");
  const importers = ["packages/ui", "packages/ext", "packages/mods"].map((dir) => `\n  ${dir}:\n    dependencies: {}\n`).join("");
  const lock = `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      left-pad:\n        specifier: ^0.1.1\n${importers}\npackages:\n\n  left-pad@0.1.1:\n    resolution: {}\n`;
  const fakeModule = (repo: string) => {
    mkdirSync(join(repo, "node_modules", "fake"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "fake", "package.json"), member("fake"));
  };
  const cases: { name: string; at: string; to: string; ignore?: boolean; setup?: (repo: string) => void }[] = [
    { name: "a member's package.json to a file outside", at: "packages/ui/package.json", to: "../../../outside-pkg.json" },
    { name: "a member folder to one outside", at: "packages/ext", to: "../../outside-ws" },
    { name: "a folder into node_modules", at: "packages/mods", to: "../node_modules/fake", setup: fakeModule },
    { name: "the root's .npmrc to a file outside", at: ".npmrc", to: "../outside-npmrc" },
    { name: "an ignored member folder to one outside", at: "packages/ext", to: "../../outside-ws", ignore: true },
  ];
  for (const [index, { name, at, to, ignore, setup }] of cases.entries()) {
    const repo = checkout(box, { "package.json": manifest(["left-pad"], { workspaces: ["packages/*"] }), "pnpm-lock.yaml": lock, ...(ignore ? { ".gitignore": `node_modules/\n${at}\n` } : {}) }, `links-${index}`);
    mkdirSync(dirname(join(repo.path, at)), { recursive: true });
    symlinkSync(to, join(repo.path, at));
    setup?.(repo.path);
    const head = commit(repo.path, {});
    assert.equal(git(repo.path, "ls-files", at) === "", ignore === true, `${name}: tracked or not`);
    const first = frozen(box, [{ path: repo.path, head }]);
    assert.equal(first.ok, true, `${name}: ${reasonOf(first)}`);
    assert.equal(states(first)[0], "dependency install: ran pnpm install --frozen-lockfile (a package.json, lockfile or package manager setting is a link, or a link leads to a folder) in N s", name);
    // The target changed: it installs (and would without that too: nothing was recorded).
    writeFileSync(join(box.dir, "outside-ws", "package.json"), member("outside-ws", ["left-pad"]));
    writeFileSync(join(box.dir, "outside-npmrc"), `fund=false\n# ${index}\n`);
    if (index === 0) {
      // The linked member gained a dependency its lockfile doesn't name: the frozen install refuses, as npm ci would.
      writeFileSync(join(box.dir, "outside-pkg.json"), member("outside-pkg", ["left-pad", "thumbhash"]));
      const refused = frozen(box, [{ path: repo.path, head }]);
      assert.equal(reasonOf(refused), "dependency install failed (pnpm install --frozen-lockfile): lockfile is out of date with package.json");
      assert.equal(refused.installs?.[0]?.why, "linked");
      writeFileSync(join(box.dir, "outside-pkg.json"), member("outside-pkg", ["left-pad"]));
    }
    const again = frozen(box, [{ path: repo.path, head }]);
    assert.equal(again.ok, true, `${name}: ${reasonOf(again)}`);
    assert.equal(again.installs?.[0]?.why, "linked", name);
    rmSync(join(repo.path, "node_modules"), { recursive: true });
  }
  assert.deepEqual(box.records(), [], "no key, no record");
  // A link to a file the install never reads (docs): it counts for nothing, and the install skips as before.
  const docs = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]), "CLAUDE.md": "# Notes\n" }, "links-docs");
  symlinkSync("CLAUDE.md", join(docs.path, "AGENTS.md"));
  const docsHead = commit(docs.path, {});
  assert.equal(frozen(box, [{ path: docs.path, head: docsHead }]).installs?.[0]?.why, "nomodules");
  assert.equal(frozen(box, [{ path: docs.path, head: docsHead }]).installs?.[0]?.why, "unchanged");
});

test("frozen: files git ignores that it would count tracked count by their bytes: a workspace member in an ignored folder installs, and refuses when the lockfile doesn't name it; a build's own package.json installs once", () => {
  const box = sandbox();
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { "": { workspaces: ["packages/*"] }, "packages/ui": {}, "node_modules/left-pad": {} } });
  const repo = checkout(box, { ".gitignore": "node_modules/\npackages/new/\ndist/\npatches/\n.yarn/\n", "package.json": manifest(["left-pad"], { workspaces: ["packages/*"] }), "packages/ui/package.json": member("ui"), "package-lock.json": lock }, "ignored");
  const targets = [{ path: repo.path, head: repo.head }];
  const first = frozen(box, targets);
  assert.equal(first.ok, true, reasonOf(first));
  // packages/new/ is ignored; it gains a package.json, a member npm ci reads, that the lockfile doesn't name.
  mkdirSync(join(repo.path, "packages", "new"));
  writeFileSync(join(repo.path, "packages", "new", "package.json"), member("new"));
  assert.equal(git(repo.path, "status", "--porcelain"), "", "git doesn't see it");
  const added = frozen(box, targets);
  assert.equal(reasonOf(added), "dependency install failed (npm ci): lockfile is out of date with package.json");
  assert.equal(added.installs?.[0]?.why, "manifest");
  // Gone again: it installs (the failed one recorded nothing), and passes.
  rmSync(join(repo.path, "packages", "new"), { recursive: true });
  assert.equal(frozen(box, targets).installs?.[0]?.why, "norecord");
  // A build's own package.json in dist/, which git ignores: it installs once, then it's part of the key.
  mkdirSync(join(repo.path, "dist", "cjs"), { recursive: true });
  writeFileSync(join(repo.path, "dist", "cjs", "package.json"), '{"type":"commonjs"}\n');
  assert.equal(frozen(box, targets).installs?.[0]?.why, "manifest");
  assert.equal(frozen(box, targets).installs?.[0]?.why, "unchanged");
  // An ignored patch, or an ignored file in .yarn (a release): they count as tracked ones do.
  mkdirSync(join(repo.path, "patches"), { recursive: true });
  writeFileSync(join(repo.path, "patches", "left-pad@0.1.1.patch"), "--- a/index.js\n+++ b/index.js\n");
  mkdirSync(join(repo.path, ".yarn", "releases"), { recursive: true });
  writeFileSync(join(repo.path, ".yarn", "releases", "yarn-4.5.0.cjs"), "// release\n");
  assert.equal(git(repo.path, "status", "--porcelain"), "", "git doesn't see them");
  assert.equal(frozen(box, targets).installs?.[0]?.why, "manifest");
  assert.equal(frozen(box, targets).installs?.[0]?.why, "unchanged");
  writeFileSync(join(repo.path, "patches", "left-pad@0.1.1.patch"), "--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n");
  assert.equal(frozen(box, targets).installs?.[0]?.why, "manifest", "a patch changed");
  writeFileSync(join(repo.path, ".yarn", "releases", "yarn-4.5.0.cjs"), "// another release\n");
  assert.equal(frozen(box, targets).installs?.[0]?.why, "manifest", "a release changed");
  // What yarn writes there at install: its cache isn't an input; its state says an install ran since (modules).
  mkdirSync(join(repo.path, ".yarn", "cache"), { recursive: true });
  writeFileSync(join(repo.path, ".yarn", "cache", "left-pad-npm-0.1.1-abc.zip"), "zip");
  assert.equal(frozen(box, targets).installs?.[0]?.why, "unchanged");
  writeFileSync(join(repo.path, ".yarn", "install-state.gz"), "state");
  assert.equal(frozen(box, targets).installs?.[0]?.why, "modules");
  assert.equal(frozen(box, targets).installs?.[0]?.why, "unchanged");
  // An ignored yarn plugin is code the install runs: no key.
  mkdirSync(join(repo.path, ".yarn", "plugins"), { recursive: true });
  writeFileSync(join(repo.path, ".yarn", "plugins", "plugin.cjs"), "module.exports = {};\n");
  assert.equal(frozen(box, targets).installs?.[0]?.why, "scripts");
  rmSync(join(repo.path, ".yarn", "plugins"), { recursive: true });
  assert.equal(frozen(box, targets).installs?.[0]?.why, "norecord");
  // Files of other names in an ignored folder, and node_modules (never walked, links to folders and all): nothing.
  writeFileSync(join(repo.path, "dist", "index.js"), "module.exports = 1;\n");
  mkdirSync(join(repo.path, "node_modules", ".cache", "x"), { recursive: true });
  writeFileSync(join(repo.path, "node_modules", ".cache", "x", "package.json"), member("x"));
  symlinkSync("../../packages", join(repo.path, "node_modules", ".cache", "packages"));
  assert.equal(frozen(box, targets).installs?.[0]?.why, "unchanged");
});

test("frozen: what the key can't follow has none, so it installs every run: a dependency, override, workspace or setting with a path; install scripts, a pnpmfile, yarn plugins", () => {
  const box = sandbox();
  const lock = pnpmLock(["left-pad", "shared"]);
  const cases: { why: string; files: Record<string, string> }[] = [
    { why: "local", files: { "package.json": manifest(["left-pad"], { dependencies: { "left-pad": "^0.1.1", shared: "file:../shared" } }) } },
    { why: "local", files: { "package.json": manifest(["left-pad"], { pnpm: { overrides: { "left-pad": "link:./vendor/left-pad" } } }) } },
    { why: "local", files: { "package.json": manifest(["left-pad"], { workspaces: ["../shared/*"] }) } },
    { why: "local", files: { "package.json": manifest(["left-pad"]), "pnpm-workspace.yaml": "packages:\n  - '../shared/*'\n" } },
    { why: "local", files: { "package.json": manifest(["left-pad"]), ".npmrc": "cafile=../certs/ca.pem\n" } },
    { why: "scripts", files: { "package.json": manifest(["left-pad"], { scripts: { test: needs("left-pad"), build: needs("left-pad"), postinstall: "node scripts/generate.js" } }) } },
    { why: "scripts", files: { "package.json": manifest(["left-pad"]), "tools/cli/package.json": JSON.stringify({ name: "cli", scripts: { prepare: "node build.js" } }) } },
    { why: "scripts", files: { "package.json": manifest(["left-pad"]), ".pnpmfile.cjs": "module.exports = { hooks: {} };\n" } },
    { why: "scripts", files: { "package.json": manifest(["left-pad"]), ".yarn/plugins/plugin.cjs": "module.exports = {};\n" } },
  ];
  for (const [index, { why, files }] of cases.entries()) {
    const repo = checkout(box, { "pnpm-lock.yaml": lock, ...files }, `unfollowed-${index}`);
    for (let i = 0; i < 2; i++) {
      const outcome = frozen(box, [{ path: repo.path, head: repo.head }]);
      assert.equal(outcome.ok, true, `${Object.keys(files).join(" ")}: ${reasonOf(outcome)}`);
      assert.equal(outcome.installs?.[0]?.why, why, JSON.stringify(files));
    }
  }
  assert.deepEqual(box.records(), []);
  // A path that's no dependency's (a script's), or a workspace: protocol: those count as usual.
  const fine = checkout(box, { "pnpm-lock.yaml": lock, "package.json": manifest(["left-pad"], { scripts: { test: "./scripts/test.sh", build: needs("left-pad") }, devDependencies: { shared: "workspace:*" } }), "scripts/test.sh": "#!/bin/sh\ntrue\n" }, "unfollowed-fine");
  assert.equal(frozen(box, [{ path: fine.path, head: fine.head }]).installs?.[0]?.why, "nomodules");
  assert.equal(frozen(box, [{ path: fine.path, head: fine.head }]).installs?.[0]?.why, "unchanged");
});

test("frozen: outside the checkout, node_modules installed into since, the managers' environment or the user's settings changed, each installs again; a check's cache doesn't", () => {
  const box = sandbox();
  const web = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]), "patches/left-pad.patch": "--- a\n+++ b\n", ".yarn/releases/yarn.cjs": "// release\n" });
  const targets = [{ path: web.path, head: web.head }];
  const why = (env: NodeJS.ProcessEnv = {}) => frozen(box, targets, { env }).installs?.[0]?.why;
  assert.equal(why(), "nomodules");
  assert.equal(why(), "unchanged");
  // Another install since (a package added at node_modules' top, or a manager's own file rewritten): it installs.
  mkdirSync(join(web.path, "node_modules", "extra"));
  assert.equal(why(), "modules");
  assert.equal(why(), "unchanged");
  writeFileSync(join(web.path, "node_modules", ".modules.yaml"), "layoutVersion: 5\n");
  assert.equal(why(), "modules");
  // A check's cache in node_modules: not an install.
  mkdirSync(join(web.path, "node_modules", ".cache", "babel"), { recursive: true });
  assert.equal(why(), "unchanged");
  // The managers' environment: it installs; one named like a credential doesn't count.
  assert.equal(why({ npm_config_node_linker: "hoisted" }), "environment");
  assert.equal(why({ npm_config_node_linker: "hoisted", npm_config__auth: "changes-every-day" }), "unchanged");
  // The user's own settings files (another home here, then its .npmrc): by their stat, never read.
  const home = join(box.dir, "home");
  mkdirSync(home);
  const env = { npm_config_node_linker: "hoisted", HOME: home };
  assert.equal(why(env), "environment");
  assert.equal(why(env), "unchanged");
  writeFileSync(join(home, ".npmrc"), "node-linker=isolated\n");
  assert.equal(why(env), "environment");
  // A tracked patch, or a file in .yarn: in the checkout.
  const patched = commit(web.path, { "patches/left-pad.patch": "--- a\n+++ b\n@@ -1 +1 @@\n" });
  assert.equal(frozen(box, [{ path: web.path, head: patched }], { env }).installs?.[0]?.why, "manifest");
  const release = commit(web.path, { ".yarn/releases/yarn.cjs": "// another release\n" });
  assert.equal(frozen(box, [{ path: web.path, head: release }], { env }).installs?.[0]?.why, "manifest");
});

test("frozen: the key fails closed: a package.json, lockfile or package manager setting that isn't committed, or git failing, installs and records nothing", () => {
  const box = sandbox();
  const web = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) });
  const targets = [{ path: web.path, head: web.head }];
  assert.equal(frozen(box, targets).ok, true);
  assert.equal(box.records().length, 1);
  // DEPS's plan by itself, as the run calls it in the verified checkout.
  const stateDir = join(box.state, "harbormaster", "installs");
  const plan = (head = web.head) => {
    const result = spawnSync("node", ["-e", DEPS, "plan", "frozen", stateDir, "0", head, web.path, join(box.dir, "index")], { cwd: web.path, env: box.env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.match(plan(), /^skip unchanged [0-9a-f]{64}-[0-9a-f]{64}-[0-9a-f]{64} pnpm pnpm-lock\.yaml pnpm install --frozen-lockfile$/);
  // Edited and not committed, or new and untracked, anywhere but node_modules: no key, so it installs and forgets the record.
  const edits: [string, string][] = [
    ["package.json", manifest(["left-pad", "thumbhash"])],
    ["pnpm-lock.yaml", pnpmLock(["left-pad", "thumbhash"])],
    ["packages/new/package.json", member("new")],
    [".npmrc", "fund=false\n"],
    ["apps/api/pnpm-workspace.yaml", "packages: []\n"],
  ];
  for (const [file, content] of edits) {
    const before = existsSync(join(web.path, file)) ? readFileSync(join(web.path, file), "utf8") : null;
    mkdirSync(dirname(join(web.path, file)), { recursive: true });
    writeFileSync(join(web.path, file), content);
    assert.equal(plan(), "run dirty none pnpm pnpm-lock.yaml pnpm install --frozen-lockfile", file);
    assert.deepEqual(box.records(), [], `${file}: the record is gone`);
    if (before === null) rmSync(join(web.path, file));
    else writeFileSync(join(web.path, file), before);
  }
  rmSync(join(web.path, "packages"), { recursive: true });
  rmSync(join(web.path, "apps"), { recursive: true });
  // Some other file, or one in node_modules: the key is the commit's.
  writeFileSync(join(web.path, "notes.txt"), "draft\n");
  writeFileSync(join(web.path, "node_modules", "package.json"), member("modules"));
  assert.match(plan(), /^run norecord [0-9a-f]{64}-[0-9a-f]{64}-[0-9a-f]{64} pnpm /);
  rmSync(join(web.path, "notes.txt"));
  // git can't read the commit: no key.
  assert.equal(plan("0".repeat(40)), "run nokey none pnpm pnpm-lock.yaml pnpm install --frozen-lockfile");
  // An install with no key records none.
  assert.equal(spawnSync("node", ["-e", DEPS, "record", stateDir, "none", "pnpm", "install"], { cwd: web.path, env: box.env }).status, 0);
  assert.deepEqual(box.records(), []);
  // In a check run, a checkout that isn't the commit refuses before any install.
  const installs = box.installs().length;
  writeFileSync(join(web.path, "package.json"), manifest(["left-pad", "thumbhash"]));
  assert.match(reasonOf(frozen(box, targets)), /isn't the approved commit's/);
  assert.equal(box.installs().length, installs, "nothing installed");
});

test("npm-shrinkwrap.json comes before package-lock.json, as npm ci reads it; frozen: the shrinkwrap alone changing installs, and refuses when it's out of date", () => {
  const box = sandbox();
  const web = checkout(box, { "package.json": manifest(["left-pad"]), "package-lock.json": npmLock(["left-pad"]), "npm-shrinkwrap.json": npmLock(["left-pad"]) });
  const targets = (head: string) => [{ path: web.path, head }];
  const first = frozen(box, targets(web.head));
  assert.equal(first.ok, true, reasonOf(first));
  // thumbhash added to package.json and the shrinkwrap; package-lock.json is stale, and npm ci doesn't read it.
  const added = commit(web.path, { "package.json": manifest(["left-pad", "thumbhash"]), "npm-shrinkwrap.json": npmLock(["left-pad", "thumbhash"]) });
  const fresh = frozen(box, targets(added));
  assert.equal(fresh.ok, true, reasonOf(fresh));
  assert.equal(states(fresh)[0], "dependency install: ran npm ci (lockfile changed) in N s");
  // Only the shrinkwrap changed (thumbhash dropped): the lockfile changed, so it installs, and fails as out of date.
  const dropped = commit(web.path, { "npm-shrinkwrap.json": npmLock(["left-pad"]) });
  assert.equal(git(web.path, "diff", "--name-only", added, dropped), "npm-shrinkwrap.json");
  const outcome = frozen(box, targets(dropped));
  assert.equal(reasonOf(outcome), "dependency install failed (npm ci): lockfile is out of date with package.json");
  assert.equal(outcome.installs?.[0]?.why, "changed");
  assert.deepEqual(outcome.runs, [], "no check ran");
  assert.deepEqual(box.installs(), ["npm ci", "npm ci", "npm ci"]);
});

test("off never installs; always installs before every run", () => {
  const box = sandbox();
  const web = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) });
  const targets = [{ path: web.path, head: web.head }];
  const off = run(box, targets, { install: "off" });
  assert.deepEqual(box.installs(), []);
  assert.equal(states(off)[0], "dependency install: skipped (off for this project)");
  assert.match(reasonOf(off), /test exited 1/, "no node_modules: the checks fail as they did before");
  for (let i = 0; i < 2; i++) {
    const always = run(box, targets, { install: "always" });
    assert.equal(always.ok, true, reasonOf(always));
    assert.equal(states(always)[0], "dependency install: ran pnpm install --frozen-lockfile (set to always) in N s");
  }
  assert.equal(box.installs().length, 2);
  assert.equal(box.records().length, 1, "always records the key it installed");
  // always where there's no key (a link among the inputs): it installs all the same, and records none.
  symlinkSync("package.json", join(web.path, ".npmrc"));
  const linked = commit(web.path, {});
  const noKey = run(box, [{ path: web.path, head: linked }], { install: "always" });
  assert.equal(noKey.ok, true, reasonOf(noKey));
  assert.equal(noKey.installs?.[0]?.why, "always");
  assert.equal(box.installs().length, 3);
  assert.deepEqual(box.records(), []);
  assert.throws(() => checksScript(targets, null, "sometimes" as DependencyInstall), /isn't a dependency install setting \(frozen, always, off\)/);
});

test("a lockfile that doesn't match package.json, under the default: the install fails, and the ship is refused with that reason, not a failing test", () => {
  const box = sandbox();
  // package.json gained thumbhash; the lockfile didn't.
  const web = checkout(box, { "package.json": manifest(["left-pad", "thumbhash"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) });
  const outcome = run(box, [{ path: web.path, head: web.head }]);
  assert.equal(reasonOf(outcome), "dependency install failed (pnpm install --frozen-lockfile): lockfile is out of date with package.json");
  assert.deepEqual(outcome.runs, [], "no check ran: never a test or build failure");
  assert.doesNotMatch(outcome.stdout, /^BOAT_CHECK \d/m);
  assert.equal(outcome.installs?.[0]?.state, "failed");
  assert.equal(outcome.installs?.[0]?.exitCode, 1);
  assert.match(states(outcome)[0]!, /^dependency install: failed: pnpm install --frozen-lockfile \(set to always\) after N s: lockfile is out of date with package\.json$/);
  assert.deepEqual(box.records(), [], "a failed install records nothing");
  // Each manager's own words for it read the same.
  const cases: [Record<string, string>, string][] = [
    [{ "package-lock.json": '{"packages":{"node_modules/left-pad":{}}}' }, "npm ci"],
    [{ "yarn.lock": "# yarn lockfile v1\nleft-pad@^0.1.1:\n" }, "yarn install --frozen-lockfile"],
    [{ "yarn.lock": "__metadata:\n  version: 8\nleft-pad@npm:^0.1.1:\n" }, "yarn install --immutable"],
    [{ "bun.lock": '{"packages":{"left-pad":[]}}' }, "bun install --frozen-lockfile"],
  ];
  for (const [lockfile, command] of cases) {
    const repo = checkout(box, { "package.json": manifest(["left-pad", "thumbhash"]), ...lockfile }, `out-of-date-${Object.keys(lockfile)[0]}-${command.split(" ").at(-1)}`);
    assert.equal(reasonOf(run(box, [{ path: repo.path, head: repo.head }])), `dependency install failed (${command}): lockfile is out of date with package.json`);
  }
});

test("the package manager and its frozen command come from the lockfile, the version from packageManager through corepack; no lockfile or package.json skips", () => {
  const box = sandbox();
  const deps = ["left-pad"];
  const cases: { files: Record<string, string>; packageManager?: string; command: string }[] = [
    { files: { "pnpm-lock.yaml": pnpmLock(deps) }, command: "pnpm install --frozen-lockfile" },
    { files: { "package-lock.json": '{"packages":{"node_modules/left-pad":{}}}' }, command: "npm ci" },
    { files: { "npm-shrinkwrap.json": '{"packages":{"node_modules/left-pad":{}}}' }, command: "npm ci" },
    { files: { "yarn.lock": "# yarn lockfile v1\n\nleft-pad@^0.1.1:\n  version \"0.1.1\"\n" }, command: "yarn install --frozen-lockfile" },
    { files: { "yarn.lock": "__metadata:\n  version: 8\n  cacheKey: 10c0\n\nleft-pad@npm:^0.1.1:\n  version: 0.1.1\n" }, command: "yarn install --immutable" },
    { files: { "bun.lock": '{"lockfileVersion":1,"packages":{"left-pad":[]}}' }, command: "bun install --frozen-lockfile" },
    { files: { "bun.lockb": "binary left-pad lockfile" }, command: "bun install --frozen-lockfile" },
    // The version the repo pins, through corepack (the sandbox has it here).
    { files: { "pnpm-lock.yaml": pnpmLock(deps) }, packageManager: "pnpm@9.12.0", command: "corepack pnpm install --frozen-lockfile" },
    { files: { "yarn.lock": "# yarn lockfile v1\nleft-pad@^0.1.1:\n" }, packageManager: "yarn@1.22.22", command: "corepack yarn install --frozen-lockfile" },
    { files: { "yarn.lock": "__metadata:\n  version: 8\nleft-pad@npm:^0.1.1:\n" }, packageManager: "yarn@4.5.0+sha512.abc", command: "corepack yarn install --immutable" },
    // Several lockfiles: packageManager picks; without one, pnpm's comes first.
    { files: { "pnpm-lock.yaml": pnpmLock(deps), "package-lock.json": '{"packages":{"node_modules/left-pad":{}}}' }, packageManager: "npm@10.9.0", command: "corepack npm ci" },
    { files: { "pnpm-lock.yaml": pnpmLock(deps), "package-lock.json": '{"packages":{"node_modules/left-pad":{}}}' }, command: "pnpm install --frozen-lockfile" },
    // bun isn't one of corepack's.
    { files: { "bun.lock": '{"packages":{"left-pad":[]}}' }, packageManager: "bun@1.2.0", command: "bun install --frozen-lockfile" },
  ];
  for (const [index, { files, packageManager, command }] of cases.entries()) {
    const repo = checkout(box, { "package.json": manifest(deps, packageManager ? { packageManager } : {}), ...files }, `repo-${index}`);
    const before = box.installs().length;
    const outcome = run(box, [{ path: repo.path, head: repo.head }]);
    assert.equal(outcome.ok, true, `${command}: ${reasonOf(outcome)}`);
    assert.equal(outcome.installs?.[0]?.command, command, JSON.stringify(files));
    assert.deepEqual(box.installs().slice(before), [command], "exactly that command ran");
  }
  // No lockfile: skipped, and said; the checks still run.
  const loose = checkout(box, { "package.json": JSON.stringify({ scripts: { test: "true" } }) }, "loose");
  const noLock = run(box, [{ path: loose.path, head: loose.head }]);
  assert.equal(noLock.ok, true, reasonOf(noLock));
  assert.deepEqual(states(noLock), ["dependency install: skipped (no lockfile)", "test: pass (exit 0)", "typecheck: none", "build: none"]);
  // No package.json (a repo with checks of the project's own): skipped, and said.
  const make = checkout(box, { Makefile: "test:\n\ttrue\n" }, "make");
  const noManifest = run(box, [{ path: make.path, head: make.head }], { checks: [{ name: "unit", command: "make test" }] });
  assert.equal(noManifest.ok, true, reasonOf(noManifest));
  assert.deepEqual(states(noManifest), ["dependency install: skipped (no package.json)", "unit: pass (exit 0)"]);
  assert.equal(box.installs().length, cases.length, "neither installed anything");
});

test("an install that changes the checkout refuses the ship: a tracked file it rewrote, or a file it left that git doesn't ignore", () => {
  const box = sandbox();
  const web = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) });
  const touched = run(box, [{ path: web.path, head: web.head }], { env: { FAKE_PM: "touch" } });
  assert.equal(reasonOf(touched), "the dependency install (pnpm install --frozen-lockfile) changed the checkout (M pnpm-lock.yaml), so the plugin won't ship a tree other than the reviewed commit");
  assert.deepEqual(touched.runs, [], "no check ran on the changed tree");
  assert.deepEqual(box.records(), []);
  const litter = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) }, "litter");
  const left = run(box, [{ path: litter.path, head: litter.head }], { env: { FAKE_PM: "litter" } });
  assert.match(reasonOf(left), /changed the checkout \(\?\? install-state\.txt\)/);
  assert.deepEqual(left.runs, []);
});

test("a failing install's reason is short and has no tokens: the registry, the network, a timeout, a missing manager", () => {
  const box = sandbox();
  const web = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) });
  const targets = [{ path: web.path, head: web.head }];
  // Built here, so no token-shaped literal is in the source.
  const secret = ["npm", "_", "x".repeat(36)].join("");
  const login = run(box, targets, { env: { FAKE_PM: "login", FAKE_PM_SECRET: secret } });
  assert.equal(reasonOf(login), "dependency install failed (pnpm install --frozen-lockfile): the registry refused access (check the sandbox's registry login)");
  assert.match(login.stdout, new RegExp(secret), "the sandbox printed it");
  assert.doesNotMatch(JSON.stringify(login.installs), new RegExp(secret), "the outcome never holds it");
  assert.ok(login.installs?.[0]?.detail.some((line) => line.includes("//registry.example.com/:_authToken=***")));
  assert.ok(login.installs?.[0]?.detail.some((line) => line.includes("https://***@registry.example.com/thumbhash")));
  const offline = run(box, targets, { env: { FAKE_PM: "network" } });
  assert.equal(reasonOf(offline), "dependency install failed (pnpm install --frozen-lockfile): the registry couldn't be reached (network error)");
  // As the run reports them.
  const target = [{ path: "/work/web", head: "a".repeat(40) }];
  const said = (done: string, ...out: string[]) =>
    reasonOf(parseChecks(["BOAT_CHECK_REQUIRED 0 test", "BOAT_INSTALL 0 run changed pnpm install --frozen-lockfile", done, ...out.map((line) => `BOAT_INSTALL_OUT 0 ${line}`)].join("\n"), target, 3));
  assert.equal(said("BOAT_INSTALL_DONE 0 124 900"), `dependency install failed (pnpm install --frozen-lockfile): it timed out after ${INSTALL_LIMIT_SECONDS / 60} minutes`);
  assert.equal(said("BOAT_INSTALL_DONE 0 127 0", "bash: pnpm: command not found"), "dependency install failed (pnpm install --frozen-lockfile): pnpm isn't installed in the sandbox");
  assert.equal(said("BOAT_INSTALL_DONE 0 1 3", "something odd happened", "npm error A complete log of this run can be found in: /tmp/x.log"), "dependency install failed (pnpm install --frozen-lockfile): exited 1: something odd happened");
  assert.equal(said(""), "dependency install failed (pnpm install --frozen-lockfile): it didn't finish");
  // The redaction itself.
  const token = ["gh", "p_", "y".repeat(30)].join("");
  for (const line of [`Authorization: Bearer ${token}`, `fetch https://bot:${token}@npm.example.com/x`, `token=${token}`, `using ${token}`, `"_password": "${token}"`])
    assert.doesNotMatch(redactSecrets(line), new RegExp(token), line);
  assert.equal(redactSecrets("ERR_PNPM_OUTDATED_LOCKFILE  Cannot install"), "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install");
});

test("the install has its own limit, on top of the checks' own; the run's whole limit makes room for it", () => {
  const box = sandbox();
  const limits = join(box.dir, "limits");
  writeFileSync(join(box.bin, "timeout"), `#!/bin/sh\necho "$1" >> '${limits}'\nshift\nexec "$@"\n`, { mode: 0o755 });
  const web = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) });
  assert.equal(run(box, [{ path: web.path, head: web.head }]).ok, true);
  assert.deepEqual(readFileSync(limits, "utf8").trim().split("\n").map(Number), [INSTALL_LIMIT_SECONDS, 3000, 3000]);
  assert.equal(INSTALL_LIMIT_SECONDS, 15 * 60);
  assert.equal(checksTimeoutMs(null, "frozen"), CHECKS_TIMEOUT_MS + 15 * 60_000);
  assert.equal(checksTimeoutMs(null, "always"), CHECKS_TIMEOUT_MS + 15 * 60_000);
  assert.equal(checksTimeoutMs(null, "off"), CHECKS_TIMEOUT_MS);
});

test("every repo of a ship installs before its own checks, the project's own checks too; a failure names its repo", () => {
  const box = sandbox();
  const web = checkout(box, { "package.json": manifest(["left-pad"]), "pnpm-lock.yaml": pnpmLock(["left-pad"]) }, "web");
  const api = checkout(box, { "package.json": manifest(["left-pad"]), "package-lock.json": '{"packages":{"node_modules/left-pad":{}}}' }, "api");
  const targets = [{ path: web.path, head: web.head, repo: "acme/web" }, { path: api.path, head: api.head, repo: "acme/api" }];
  // The project's own check in acme/api needs its packages too.
  const checks = [{ name: "unit", command: needs("left-pad"), repo: "acme/api" }];
  const both = run(box, targets, { checks });
  assert.equal(both.ok, true, reasonOf(both));
  assert.deepEqual(states(both), [
    "web:dependency install: ran pnpm install --frozen-lockfile (set to always) in N s",
    "api:dependency install: ran npm ci (set to always) in N s",
    "web:test: pass (exit 0)",
    "web:typecheck: none",
    "web:build: pass (exit 0)",
    "api:unit: pass (exit 0)",
  ]);
  // acme/api's lockfile changed but fell behind its package.json: the ship is refused for it, by name; acme/web's
  // checks ran and passed.
  const behind = commit(api.path, { "package.json": manifest(["left-pad", "thumbhash"]), "package-lock.json": '{"lockfileVersion":3,"packages":{"node_modules/left-pad":{}}}' });
  const refused = run(box, [targets[0]!, { ...targets[1]!, head: behind }], { checks });
  assert.equal(reasonOf(refused), "dependency install failed (npm ci) in acme/api: lockfile is out of date with package.json");
  assert.deepEqual(refused.runs.map((check) => `${check.name}=${check.state}`), ["test=pass", "typecheck=none", "build=pass"]);
});

test("the setting: always by default and not written down; bb boat project set --install changes it, shows it with the project, and a backup restores it", async (t) => {
  // The project model.
  const base = { name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }] };
  assert.equal("dependencyInstall" in normalizeProject(base), false);
  const off = normalizeProject({ ...base, dependencyInstall: "off" });
  assert.equal(off.dependencyInstall, "off");
  assert.equal(normalizeProject(base, off).dependencyInstall, "off", "left out: kept");
  assert.equal(normalizeProject({ ...base, dependencyInstall: "frozen" }).dependencyInstall, "frozen");
  assert.equal("dependencyInstall" in normalizeProject({ ...base, dependencyInstall: "always" }, off), false);
  assert.throws(() => normalizeProject({ ...base, dependencyInstall: "sometimes" as DependencyInstall }));
  // Through the CLI and RPC, in bb's fake host.
  process.env.FAKE_BOAT_STATE = join(mkdtempSync(join(tmpdir(), "boat-deps-cli-")), "state.json");
  const { bb, harness } = await createTestHost({
    pluginId: "boat",
    settings: { boatPath: fileURLToPath(new URL("../src/providers/boat/fixtures/fake-boat.mjs", import.meta.url)), evidenceUploader: "" },
  });
  t.after(() => harness.lifecycle.dispose());
  // The machine the CLI runs on, for config import.
  const files = new Map<string, string>();
  harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_1" }));
  harness.sdk.stub("files.read", async ({ path }: { path: string }) => {
    const content = files.get(path);
    if (content === undefined) throw new Error(`ENOENT: no such file ${path}`);
    return { content, contentEncoding: "utf8", sizeBytes: Buffer.byteLength(content) };
  });
  await plugin(bb);
  const added = await harness.runCli(["project", "add", "--name", "Web app", "--repo", "acme/web@main"]);
  assert.equal(added.exitCode, 0, added.stderr);
  assert.match(added.stdout, /  dependency install always/);
  const project = async () => ((await harness.callRpc("projects", null)) as { projects: { id: string; dependencyInstall?: string }[] }).projects[0]!;
  assert.equal("dependencyInstall" in (await project()), false);
  const set = await harness.runCli(["project", "set", "web-app", "--install", "frozen"]);
  assert.equal(set.exitCode, 0, set.stderr);
  assert.match(set.stdout, /  dependency install frozen/);
  assert.equal((await project()).dependencyInstall, "frozen");
  // Another change leaves it; the list shows it where it shows the checks.
  assert.equal((await harness.runCli(["project", "set", "web-app", "--delivery", "push"])).exitCode, 0);
  assert.match((await harness.runCli(["project", "list"])).stdout, /ships after approval.*  dependency install frozen/);
  const invalid = await harness.runCli(["project", "set", "web-app", "--install", "sometimes"]);
  assert.notEqual(invalid.exitCode, 0);
  // The settings page's saveProject sets it too, and leaving it out keeps it.
  const saved = (await harness.callRpc("saveProject", { id: "web-app", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }], environment: null, snapshot: null, protocolPath: null, dependencyInstall: "off" })) as { project: { dependencyInstall?: string } };
  assert.equal(saved.project.dependencyInstall, "off");
  await harness.callRpc("saveProject", { id: "web-app", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }], environment: null, snapshot: null, protocolPath: null });
  assert.equal((await project()).dependencyInstall, "off");
  // A backup has it and restores it; one without it (older, or always) puts back the default.
  const exported = JSON.parse((await harness.runCli(["config", "export"])).stdout) as { projects: { dependencyInstall?: string }[] };
  assert.equal(exported.projects[0]!.dependencyInstall, "off");
  assert.equal((await harness.runCli(["project", "set", "web-app", "--install", "always"])).exitCode, 0);
  assert.equal("dependencyInstall" in (await project()), false);
  const restore = async (file: unknown) => {
    files.set("/work/backup.json", JSON.stringify(file));
    const result = await harness.runCli(["config", "import", "backup.json"], { cwd: "/work" });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await restore(exported);
  assert.equal((await project()).dependencyInstall, "off");
  const { dependencyInstall: _off, ...older } = exported.projects[0]!;
  await restore({ ...exported, projects: [older] });
  assert.equal("dependencyInstall" in (await project()), false);
});
