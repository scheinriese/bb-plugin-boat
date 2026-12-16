// What `boat exec --timeout <above 600 or 0>` and `boat exec --attach <pid>`
// print, read into one command result. Both stream JSON lines (boat CLI
// 1.0.155); the exit code is the exit event's (with a timeout above 600 the
// CLI itself exits 0):
//
//   {"processId":315436,"stderrOffset":0,"stdoutOffset":0,"type":"attached"}
//   {"data":"out-line\n","nextOffset":9,"type":"stdout"}
//   {"data":"err-line\n","nextOffset":9,"type":"stderr"}
//   {"exitCode":3,"signal":null,"status":"exited","stderrOffset":9,"stdoutOffset":9,"type":"exit"}
//
// A held exec (`--timeout` 1–600) is one silent request that boat.dev's path
// (a VPN, say) drops at 60 s; the stream keeps traffic flowing. When a
// stream drops anyway, `--attach` prints the output again from the start:
// the offsets say what's already held, so nothing counts twice.
import { constants } from "node:os";
import { MAX_CAPTURE_BYTES, num, str, type JsonRecord } from "./cli.ts";

/** One of a command's outputs, as far as boat's offsets say it's been read. */
class Channel {
  private readonly parts: string[] = [];
  private kept = 0;
  /** boat's offset up to which this output is held. */
  private held = 0;
  /** Where the next chunk of this attach starts (null: no attach said). */
  private at: number | null = null;
  /** An attach started past what's held: some output never arrived. */
  lost = false;

  attached(offset: number | null): void {
    this.at = offset ?? 0;
    if (this.at > this.held) this.lost = true;
  }

  add(data: string, next: number | null): void {
    if (next === null) {
      // No offsets: the chunk as printed.
      this.keep(data);
      return;
    }
    const start = this.at ?? this.held;
    this.at = next;
    // A reattach prints the output again from the start: skip what's held.
    if (next <= this.held) return;
    if (start > this.held) this.lost = true;
    const skip = Math.max(0, this.held - start);
    this.keep(skip === 0 ? data : Buffer.from(data, "utf8").subarray(skip).toString("utf8"));
    this.held = next;
  }

  /** The output kept so far, the oldest first (capped like every boat call). */
  text(): string {
    return this.parts.join("");
  }

  set(text: string): void {
    this.parts.length = 0;
    this.kept = 0;
    this.keep(text);
  }

  private keep(data: string): void {
    if (this.kept >= MAX_CAPTURE_BYTES || data === "") return;
    const piece = data.length > MAX_CAPTURE_BYTES - this.kept ? data.slice(0, MAX_CAPTURE_BYTES - this.kept) : data;
    this.parts.push(piece);
    this.kept += piece.length;
  }
}

/** A command's exit as boat reports it: its exit code, or 128 + the signal that ended it. */
function exitCodeOf(record: JsonRecord): number {
  const code = num(record.exitCode);
  if (code !== null) return code;
  const signal = str(record.signal);
  const number = signal === null ? undefined : (constants.signals as Record<string, number | undefined>)[signal.toUpperCase()];
  return number === undefined ? 1 : 128 + number;
}

/** The records of one command, across its first stream and every reattach. */
export class ExecOutput {
  /** The command's process id in the sandbox (from "attached"): what --attach and --kill take. */
  processId: number | null = null;
  /** The command's exit code, once boat says it ended. */
  exitCode: number | null = null;
  /** boat's error record from the current stream, if it printed one. */
  error: JsonRecord | null = null;
  /** Records other than errors, over every stream: each one is contact with the sandbox. */
  seen = 0;
  private readonly stdout = new Channel();
  private readonly stderr = new Channel();

  take(record: JsonRecord): void {
    if (record.event === "error") {
      this.error = record;
      return;
    }
    this.seen += 1;
    switch (record.type) {
      case "attached":
        this.processId = num(record.processId) ?? this.processId;
        this.stdout.attached(num(record.stdoutOffset));
        this.stderr.attached(num(record.stderrOffset));
        return;
      case "stdout":
      case "stderr":
        (record.type === "stdout" ? this.stdout : this.stderr).add(typeof record.data === "string" ? record.data : "", num(record.nextOffset));
        return;
      case "exit":
        this.exitCode = exitCodeOf(record);
        return;
      default:
        // An older CLI answers with one record: the whole result.
        if (record.type === undefined && num(record.exitCode) !== null) {
          this.stdout.set(typeof record.stdout === "string" ? record.stdout : "");
          this.stderr.set(typeof record.stderr === "string" ? record.stderr : "");
          this.exitCode = num(record.exitCode);
        }
    }
  }

  /** Some of the output never arrived (a reattach started past it). */
  get lost(): boolean {
    return this.stdout.lost || this.stderr.lost;
  }

  /** The result, once the command ended (null: it hasn't, as far as boat said). */
  result(): { exitCode: number; stdout: string; stderr: string } | null {
    if (this.exitCode === null) return null;
    return { exitCode: this.exitCode, stdout: this.stdout.text(), stderr: this.stderr.text() };
  }
}
