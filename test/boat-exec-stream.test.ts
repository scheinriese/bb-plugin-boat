// Sandbox commands through boat.dev's 60 s cut of held requests (a VPN on
// the bb machine drops any silent request/response at exactly 60 s):
// BoatApi.exec streams (`boat exec --timeout <above 600>`), reattaches with
// `--attach <pid>` when the stream drops anyway, and only the command's exit
// code decides. The fake transport below runs on a virtual clock and cuts
// connections at 60 s, like the real path did.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BoatApi, execRemoteSeconds, type ExecClock } from "../src/providers/boat/api.ts";
import { BoatCli, BoatError, type BoatRunResult, type BoatStreamResult, type JsonRecord } from "../src/providers/boat/cli.ts";
import { ExecOutput } from "../src/providers/boat/exec-stream.ts";
import { createBoatProvider } from "../src/providers/boat/provider.ts";
import { CHECKS_TIMEOUT_MS, checksScript, checkStates, parseChecks } from "../src/auto-checks.ts";

const CUT_MS = 60_000;
const CUT = "could not reach the Boat API at https://boat.dev: error sending request for url (https://boat.dev/api/boat/sandboxes/bx_1/commands): client error (SendRequest): connection error: peer closed connection without sending TLS close_notify";

/** What a command does in the fake sandbox: output at times (ms after it starts), then its exit. */
interface Program {
  output: { at: number; type: "stdout" | "stderr"; data: string }[];
  durationMs: number;
  exitCode: number;
}

/**
 * boat.dev behind a path that drops connections at 60 s, on a virtual clock.
 * `cutStreams` false: only held requests (`--timeout` 1–600) are cut, as measured
 * through the VPN; true: every connection, streams too (the worst case).
 */
class CuttingBoat {
  now = 0;
  readonly calls: string[][] = [];
  readonly killed: number[] = [];
  private readonly processes = new Map<number, { startedAt: number; program: Program; endedAt: number | null }>();
  private nextPid = 315_436;
  abortAt: { at: number; controller: AbortController } | null = null;
  /** --attach answers this instead of the process (boat's error record). */
  attachError: JsonRecord | null = null;
  /** A new exec answers this instead of starting anything. */
  startError: JsonRecord | null = null;

  private readonly program: (script: string) => Program;
  private readonly cutStreams: boolean;

  constructor(program: (script: string) => Program, cutStreams = false) {
    this.program = program;
    this.cutStreams = cutStreams;
  }

  readonly clock: ExecClock = {
    now: () => this.now,
    sleep: async (ms, signal) => {
      if (this.abortAt !== null && this.now + ms >= this.abortAt.at) {
        this.now = this.abortAt.at;
        this.abortAt.controller.abort();
      }
      if (signal?.aborted) throw new BoatError("boat call aborted", { code: "aborted" });
      this.now += ms;
    },
  };

  api(): BoatApi {
    return new BoatApi(this as unknown as BoatCli, this.clock);
  }

  /** `boat exec --kill <pid>`. */
  async run(args: string[]): Promise<BoatRunResult> {
    this.calls.push(args);
    const pid = Number(args[args.indexOf("--kill") + 1]);
    const process = this.processes.get(pid);
    if (process && process.endedAt === null) process.endedAt = this.now;
    this.killed.push(pid);
    return { exitCode: 0, stdout: "", stderr: "", records: [] };
  }

  async stream(args: string[], onRecord: (record: JsonRecord) => void, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<BoatStreamResult> {
    this.calls.push(args);
    if (options.signal?.aborted) throw new BoatError("boat call aborted", { code: "aborted" });
    const opened = this.now;
    // boat holds one silent request for --timeout 1–600; 0 or above 600 streams.
    const timeoutIndex = args.indexOf("--timeout");
    const limit = timeoutIndex === -1 ? null : Number(args[timeoutIndex + 1]);
    const held = limit !== null && limit > 0 && limit <= 600;
    let pid: number;
    if (args.includes("--attach")) {
      pid = Number(args[args.indexOf("--attach") + 1]);
      if (this.attachError !== null || !this.processes.has(pid)) {
        onRecord(this.attachError ?? { event: "error", code: "not_found", error: "no such process", status: 404 });
        return { exitCode: 1, stderr: "" };
      }
    } else {
      if (this.startError !== null) {
        onRecord(this.startError);
        return { exitCode: 1, stderr: "" };
      }
      pid = this.nextPid++;
      this.processes.set(pid, { startedAt: this.now, program: this.program(args.at(-1)!), endedAt: null });
    }
    const process = this.processes.get(pid)!;
    const end = process.endedAt ?? process.startedAt + process.program.durationMs;
    const cutAt = held || this.cutStreams ? opened + CUT_MS : Infinity;
    const timeoutAt = opened + (options.timeoutMs ?? 60_000);
    const abortAt = this.abortAt?.at ?? Infinity;
    const stop = Math.min(end, cutAt, timeoutAt, abortAt);
    const written = process.program.output.filter((chunk) => process.startedAt + chunk.at <= stop);
    const offsets = { stdout: 0, stderr: 0 };
    const sized = written.map((chunk) => ({ ...chunk, nextOffset: (offsets[chunk.type] += Buffer.byteLength(chunk.data)) }));
    this.now = stop;
    if (held) {
      // The old held exec: one answer at the end, or the cut.
      if (stop === end) {
        onRecord({ exitCode: process.program.exitCode, stdout: sized.filter((c) => c.type === "stdout").map((c) => c.data).join(""), stderr: sized.filter((c) => c.type === "stderr").map((c) => c.data).join("") });
        return { exitCode: process.program.exitCode, stderr: "" };
      }
      onRecord({ event: "error", error: CUT });
      return { exitCode: 1, stderr: "" };
    }
    // --attach (and the start) print the output from the start.
    onRecord({ processId: pid, stderrOffset: 0, stdoutOffset: 0, type: "attached" });
    for (const chunk of sized) onRecord({ data: chunk.data, nextOffset: chunk.nextOffset, type: chunk.type });
    if (stop === end) {
      const code = process.endedAt === null ? process.program.exitCode : null;
      onRecord({ exitCode: code, signal: code === null ? "SIGTERM" : null, status: "exited", stderrOffset: offsets.stderr, stdoutOffset: offsets.stdout, type: "exit" });
      // With --timeout above 600 the CLI itself exits 0, whatever the command's code.
      return { exitCode: 0, stderr: "" };
    }
    if (stop === abortAt) {
      this.abortAt!.controller.abort();
      throw new BoatError("boat call aborted", { code: "aborted" });
    }
    if (stop === timeoutAt) throw new BoatError(`boat exec timed out after ${Math.round((options.timeoutMs ?? 60_000) / 1000)}s`, { code: "boat_timeout" });
    onRecord({ event: "error", error: CUT });
    return { exitCode: 1, stderr: "" };
  }
}

const sleeper = (seconds: number, exitCode: number, output: Program["output"] = []): Program => ({ durationMs: seconds * 1000, exitCode, output });

test("the incident: a held exec dies at 60 s; exec streams (--timeout above 600) and returns the command's output and exit code", async () => {
  const boat = new CuttingBoat((script) =>
    script.includes("sleep 130") ? sleeper(130, 0, [{ at: 130_000, type: "stdout", data: "done\n" }])
      : sleeper(75, 3, [{ at: 1_000, type: "stdout", data: "out-line\n" }, { at: 2_000, type: "stderr", data: "err-line\n" }]));
  // What exec used to send, through the same path: cut after exactly 60 s, no exit code.
  const records: JsonRecord[] = [];
  const old = await boat.stream(["exec", "bx_1", "--timeout", "200", "--", "sh", "-c", "sleep 130; echo done"], (record) => records.push(record));
  assert.equal(old.exitCode, 1);
  assert.equal(boat.now, CUT_MS);
  assert.match(String(records.at(-1)?.error), /peer closed connection without sending TLS close_notify/);

  boat.now = 0;
  boat.calls.length = 0;
  const api = boat.api();
  assert.deepEqual(await api.exec("bx_1", "sleep 130; echo done", { timeoutMs: 200_000 }), { exitCode: 0, stdout: "done\n", stderr: "" });
  // boat's own limit: the caller's 200 s plus a minute, and above 600 so it streams.
  assert.deepEqual(boat.calls, [["exec", "bx_1", "--timeout", "601", "--", "bash", "-lc", "sleep 130; echo done"]]);
  assert.equal(boat.now, 130_000);
  // The 75 s command that exits 3, as reproduced through the VPN; login false is a plain bash -c.
  assert.deepEqual(await api.exec("bx_1", "sleep 75; exit 3", { timeoutMs: 200_000, login: false }), { exitCode: 3, stdout: "out-line\n", stderr: "err-line\n" });
  assert.deepEqual(boat.calls.at(-1)!.slice(-3), ["bash", "-c", "sleep 75; exit 3"]);
  assert.ok(boat.calls.every((call) => !call.includes("--timeout") || Number(call[call.indexOf("--timeout") + 1]) > 600), "never a held exec");
});

test("boat's own limit: above 600 (it streams) and a minute past the caller's deadline (bb may not be there to stop it)", () => {
  assert.equal(execRemoteSeconds(5_000), 601);
  assert.equal(execRemoteSeconds(30_000), 601);
  assert.equal(execRemoteSeconds(540_000), 601);
  assert.equal(execRemoteSeconds(541_000), 601);
  assert.equal(execRemoteSeconds(542_000), 602);
  assert.equal(execRemoteSeconds(600_000), 660);
  assert.equal(execRemoteSeconds(120_500), 601);
  assert.equal(execRemoteSeconds(1_200_001), 1261);
  // The auto-ship check run: its 155 minutes (50 a check, and 5 more), then boat's a minute later.
  assert.equal(execRemoteSeconds(CHECKS_TIMEOUT_MS), 9360);
});

test("every connection cut at 60 s, streams too: exec reattaches, keeps each line once, and boat's exit code decides", async () => {
  const boat = new CuttingBoat(() =>
    sleeper(200, 7, [
      { at: 10_000, type: "stdout", data: "one\n" },
      { at: 70_000, type: "stderr", data: "warn: two\n" },
      { at: 130_000, type: "stdout", data: "three ü\n" },
      { at: 190_000, type: "stdout", data: "four\n" },
    ]), true);
  const result = await boat.api().exec("bx_1", "long", { timeoutMs: 300_000 });
  assert.deepEqual(result, { exitCode: 7, stdout: "one\nthree ü\nfour\n", stderr: "warn: two\n" });
  const pid = "315436";
  assert.deepEqual(boat.calls.map((call) => call.slice(2, 4)), [["--timeout", "601"], ["--attach", pid], ["--attach", pid], ["--attach", pid]]);
  // Each stream lasted 60 s, so each reattach went at once: done when the command was.
  assert.equal(boat.now, 200_000);
  assert.deepEqual(boat.killed, []);
});

test("the check run through cuts: the script byte-identical, its markers whole, only real exit codes fail it", async () => {
  const targets = [{ path: "/home/user/work/web", head: "a".repeat(40) }];
  const script = checksScript(targets);
  const run = (testCode: number) => new CuttingBoat((sent) => {
    assert.equal(sent, script, "the check run's script, byte for byte");
    return sleeper(150, 0, [
      { at: 5_000, type: "stdout", data: "BOAT_CHECK_REQUIRED 0 test typecheck\n" },
      { at: 50_000, type: "stdout", data: "BOAT_CHECK 0 test " },
      { at: 95_000, type: "stdout", data: `${testCode}\n${testCode === 0 ? "" : "BOAT_CHECK_OUT 0 test 1 failing\n"}` },
      { at: 140_000, type: "stdout", data: "BOAT_CHECK 0 typecheck 0\nBOAT_CHECK 0 build none\n" },
      { at: 149_000, type: "stdout", data: "BOAT_CHECKS_DONE\n" },
    ]);
  }, true);
  // Through the provider, as BoatService.runChecks calls it.
  const green = run(0);
  const provider = createBoatProvider(green.api());
  const passed = await provider.exec("bx_1", script, { timeoutMs: CHECKS_TIMEOUT_MS });
  assert.ok(green.calls.length > 1, "it was cut, and reattached");
  assert.equal(green.calls[0]!.at(-2), "-lc");
  assert.deepEqual(green.calls[0]!.slice(2, 4), ["--timeout", "9360"]);
  const outcome = parseChecks(passed.stdout, targets, passed.exitCode);
  assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.reason);
  assert.deepEqual(checkStates(outcome.runs), [{ name: "test", state: "pass (exit 0)" }, { name: "typecheck", state: "pass (exit 0)" }, { name: "build", state: "none" }]);
  // A failing test is the test's exit code, never the cut's.
  const red = run(1);
  const failed = await createBoatProvider(red.api()).exec("bx_1", script, { timeoutMs: CHECKS_TIMEOUT_MS });
  const refused = parseChecks(failed.stdout, targets, failed.exitCode);
  assert.equal(refused.ok, false);
  assert.match((refused as { reason: string }).reason, /^the checks the plugin ran failed: test exited 1 \(1 failing\)$/);
});

test("the check run's limit holds every check's 50 minutes: a 35-minute test suite passes, and so do three checks that use their whole limit", async () => {
  const MIN = 60_000;
  const targets = [{ path: "/home/user/work/web", head: "a".repeat(40) }];
  const script = checksScript(targets);
  /** A check run on the virtual clock: setup, then each check's result when it ends (minutes from the start), then the end marker. */
  const checkRun = (ends: [string, number][], doneAt: number): Program => ({
    durationMs: doneAt * MIN,
    exitCode: 0,
    output: [
      { at: MIN, type: "stdout", data: "BOAT_CHECK_REQUIRED 0 test typecheck build\n" },
      ...ends.map(([name, at]) => ({ at: at * MIN, type: "stdout" as const, data: `BOAT_CHECK 0 ${name} 0\n` })),
      { at: doneAt * MIN, type: "stdout", data: "BOAT_CHECKS_DONE\n" },
    ],
  });
  const runChecks = async (program: Program) => {
    const boat = new CuttingBoat(() => program, true);
    const result = await createBoatProvider(boat.api()).exec("bx_1", script, { timeoutMs: CHECKS_TIMEOUT_MS });
    assert.deepEqual(boat.calls[0]!.slice(2, 4), ["--timeout", "9360"]);
    assert.deepEqual(boat.killed, []);
    return parseChecks(result.stdout, targets, result.exitCode);
  };
  // The repro: the test suite alone takes 35 minutes (past the old 20), then typecheck and build.
  const repro = await runChecks(checkRun([["test", 36], ["typecheck", 40], ["build", 46]], 47));
  assert.equal(repro.ok, true, repro.ok ? "" : repro.reason);
  // Each check runs up to its 50 minutes, with 4 minutes of setup and verification: still inside the run's 155.
  const whole = await runChecks(checkRun([["test", 51], ["typecheck", 101], ["build", 151]], 154));
  assert.equal(whole.ok, true, whole.ok ? "" : whole.reason);
  assert.deepEqual(checkStates(whole.runs), [{ name: "test", state: "pass (exit 0)" }, { name: "typecheck", state: "pass (exit 0)" }, { name: "build", state: "pass (exit 0)" }]);
  // A run past its 155 minutes is stopped there, and nothing passes.
  const stuck = new CuttingBoat(() => checkRun([["test", 51], ["typecheck", 101]], 200), true);
  await assert.rejects(createBoatProvider(stuck.api()).exec("bx_1", script, { timeoutMs: CHECKS_TIMEOUT_MS }), (error: unknown) =>
    error instanceof BoatError && error.code === "boat_timeout" && error.message === "boat exec timed out after 9300s");
  assert.equal(stuck.now, 155 * MIN);
  assert.deepEqual(stuck.killed, [315_436]);
});

test("the caller's deadline: exec stops the command with --kill and throws boat_timeout", async () => {
  const boat = new CuttingBoat(() => sleeper(600, 0), true);
  await assert.rejects(boat.api().exec("bx_1", "slow", { timeoutMs: 150_000 }), (error: unknown) =>
    error instanceof BoatError && error.code === "boat_timeout" && error.message === "boat exec timed out after 150s");
  assert.equal(boat.now, 150_000);
  assert.deepEqual(boat.calls.at(-1), ["exec", "bx_1", "--kill", "315436"]);
  assert.deepEqual(boat.killed, [315_436]);
});

test("an abort stops the command too", async () => {
  const boat = new CuttingBoat(() => sleeper(600, 0));
  const controller = new AbortController();
  boat.abortAt = { at: 30_000, controller };
  await assert.rejects(boat.api().exec("bx_1", "slow", { timeoutMs: 900_000, signal: controller.signal }), (error: unknown) => error instanceof BoatError && error.code === "aborted");
  assert.deepEqual(boat.killed, [315_436]);
});

test("boat's error before the command started is thrown as before: nothing reattached, nothing run twice", async () => {
  const boat = new CuttingBoat(() => sleeper(1, 0));
  boat.startError = { event: "error", code: "unauthorized", error: "not signed in, or your session expired. run `boat login`", status: 401 };
  await assert.rejects(boat.api().exec("bx_1", "git push", { timeoutMs: 300_000 }), (error: unknown) => error instanceof BoatError && error.code === "unauthorized" && error.status === 401);
  boat.startError = { event: "error", error: CUT };
  await assert.rejects(boat.api().exec("bx_1", "git push", { timeoutMs: 300_000 }), (error: unknown) => error instanceof BoatError && /close_notify/.test(error.message));
  assert.equal(boat.calls.length, 2);
  assert.deepEqual(boat.killed, []);
});

test("a reattach boat refuses for good (the process is gone) throws boat's error; one that keeps failing gives up after 5 minutes", async () => {
  const gone = new CuttingBoat(() => sleeper(300, 0), true);
  gone.attachError = { event: "error", code: "not_found", error: "no such process", status: 404 };
  await assert.rejects(gone.api().exec("bx_1", "long", { timeoutMs: 600_000 }), (error: unknown) => error instanceof BoatError && error.code === "not_found");
  assert.equal(gone.calls.length, 2);
  // boat.dev unreachable: reattaches back off (up to 10 s apart), then give up and try to stop the command.
  const down = new CuttingBoat(() => sleeper(3000, 0), true);
  down.attachError = { event: "error", error: CUT };
  await assert.rejects(down.api().exec("bx_1", "checks", { timeoutMs: CHECKS_TIMEOUT_MS }), (error: unknown) => error instanceof BoatError && /close_notify/.test(error.message));
  assert.ok(down.now >= CUT_MS + 5 * 60_000 && down.now < CUT_MS + 6 * 60_000, String(down.now));
  const attaches = down.calls.filter((call) => call.includes("--attach")).length;
  assert.ok(attaches > 25 && attaches < 45, String(attaches));
  assert.deepEqual(down.killed, [315_436]);
});

test("exec's output: offsets skip what a reattach prints again, a gap is lost output, 8 MiB each at most, and an older CLI's one record", () => {
  // The first stream got 12 bytes; the reattach prints 17 from the start in one chunk.
  const replay = new ExecOutput();
  for (const record of [
    { processId: 9, stdoutOffset: 0, stderrOffset: 0, type: "attached" },
    { data: "hello ", nextOffset: 6, type: "stdout" },
    { data: "world\n", nextOffset: 12, type: "stdout" },
    { processId: 9, stdoutOffset: 0, stderrOffset: 0, type: "attached" },
    { data: "hello world\nmore\n", nextOffset: 17, type: "stdout" },
    { exitCode: 0, signal: null, status: "exited", stdoutOffset: 17, stderrOffset: 0, type: "exit" },
  ]) replay.take(record);
  assert.deepEqual(replay.result(), { exitCode: 0, stdout: "hello world\nmore\n", stderr: "" });
  assert.equal(replay.lost, false);
  // A reattach that starts past what's held: some output never arrived.
  const gap = new ExecOutput();
  gap.take({ processId: 9, stdoutOffset: 0, stderrOffset: 0, type: "attached" });
  gap.take({ data: "abc", nextOffset: 3, type: "stdout" });
  gap.take({ processId: 9, stdoutOffset: 10, stderrOffset: 0, type: "attached" });
  assert.equal(gap.lost, true);
  // Killed by a signal: 128 + its number.
  const killed = new ExecOutput();
  killed.take({ exitCode: null, signal: "SIGKILL", status: "exited", type: "exit" });
  assert.equal(killed.result()?.exitCode, 137);
  // The capture limit, the oldest kept.
  const big = new ExecOutput();
  const chunk = "x".repeat(1024 * 1024 - 1) + "\n";
  for (let index = 0; index < 9; index += 1) big.take({ data: index === 0 ? `first${chunk.slice(5)}` : chunk, nextOffset: (index + 1) * chunk.length, type: "stdout" });
  big.take({ exitCode: 0, type: "exit" });
  const kept = big.result()!.stdout;
  assert.equal(kept.length, 8 * 1024 * 1024);
  assert.ok(kept.startsWith("first"));
  // boat CLIs that answer with one record still read.
  const legacy = new ExecOutput();
  legacy.take({ exitCode: 2, stdout: "a\n", stderr: "b\n" });
  assert.deepEqual(legacy.result(), { exitCode: 2, stdout: "a\n", stderr: "b\n" });
  // A gap reaches exec as an error, never as a result.
  return assert.rejects(
    new BoatApi({
      stream: async (_args: string[], onRecord: (record: JsonRecord) => void) => {
        for (const record of [
          { processId: 9, stdoutOffset: 4, stderrOffset: 0, type: "attached" },
          { data: "BOAT_CHECKS_DONE\n", nextOffset: 21, type: "stdout" },
          { exitCode: 0, type: "exit" },
        ]) onRecord(record);
        return { exitCode: 0, stderr: "" };
      },
    } as unknown as BoatCli).exec("bx_1", "x"),
    (error: unknown) => error instanceof BoatError && error.code === "boat_output_lost",
  );
});

test("the real CLI wrapper: a stream that drops mid-line is reattached, JSON lines split across writes still read", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "boat-stream-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, "boat");
  const calls = join(dir, "calls");
  writeFileSync(binary, `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
const line = (value) => JSON.stringify(value) + "\\n";
const attached = line({ processId: 41, stderrOffset: 0, stdoutOffset: 0, type: "attached" });
const first = line({ data: "BOAT_CHECK 0 test 0\\n", nextOffset: 20, type: "stdout" });
if (args.includes("--attach")) {
  // From the start again, the exit split over two writes.
  const exit = line({ exitCode: 3, signal: null, status: "exited", stderrOffset: 4, stdoutOffset: 37, type: "exit" });
  process.stdout.write(attached + first + line({ data: "BOAT_CHECKS_DONE\\n", nextOffset: 37, type: "stdout" }) + line({ data: "err\\n", nextOffset: 4, type: "stderr" }) + exit.slice(0, 20));
  // The CLI itself exits 0 in this mode: only the exit event has the command's code.
  setTimeout(() => { process.stdout.write(exit.slice(20)); }, 50);
} else {
  process.stdout.write(attached + first + line({ event: "error", error: ${JSON.stringify(CUT)} }));
  process.exitCode = 1;
}
`);
  chmodSync(binary, 0o755);
  const api = new BoatApi(new BoatCli(async () => binary));
  assert.deepEqual(await api.exec("bx_1", "checks", { timeoutMs: 120_000 }), { exitCode: 3, stdout: "BOAT_CHECK 0 test 0\nBOAT_CHECKS_DONE\n", stderr: "err\n" });
  const { readFileSync } = await import("node:fs");
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n").map((entry) => JSON.parse(entry)), [
    ["exec", "--json", "bx_1", "--timeout", "601", "--", "bash", "-lc", "checks"],
    ["exec", "--json", "bx_1", "--attach", "41"],
  ]);
});
