import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("npm run build uses the pinned CLI for both plugins without re-executing an inherited BB_CLI", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "boat-build-command-"));
  const log = join(dir, "calls.jsonl");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // No network or real bb: record what the package script asks npx to run.
  writeFileSync(join(dir, "npx"), `#!${process.execPath}
const fs = require("node:fs");
if (process.env.BB_CLI !== undefined) throw new Error("BB_CLI would replace the pinned CLI");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.BOAT_BUILD_TEST_FAIL === "1") process.exit(19);
`, { mode: 0o700 });
  const run = (extra: Record<string, string>) => spawnSync("npm", ["run", "--silent", "build"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8",
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, ...extra },
  });
  const args = (path: string) => ["--yes", "--package=bb-app@0.50.1", "--", "bb", "plugin", "build", path];
  const calls = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const built = run({ BB_CLI: join(dir, "unusable-bb"), BOAT_BUILD_TEST_FAIL: "0" });
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual(calls(), [args("."), args("./harbor")]);
  writeFileSync(log, "");
  const failed = run({ BB_CLI: join(dir, "unusable-bb"), BOAT_BUILD_TEST_FAIL: "1" });
  assert.equal(failed.status, 19, failed.stderr);
  assert.deepEqual(calls(), [args(".")], "a failed boat build stops before harbor");
});
