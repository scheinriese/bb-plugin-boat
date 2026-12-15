// Test helpers: a ship task in the fake sandbox, and the head the plugin reads there.
import type { makeService } from "./fakes.ts";

type Env = ReturnType<typeof makeService>;
export const HEAD_A = "a".repeat(40);
export const HEAD_B = "b".repeat(40);
const BASE = "c".repeat(40);

/** What src/review-heads.ts headsScript prints for one repo. */
export const headsOutput = (head: string, commits = 2, branch = "boat/sticky-header") => `BOAT_HEAD 0 ${head} ${BASE} ${branch} ${commits}\n`;

/** Answer the plugin's head reads with whatever `head()` says now; other scripts as before. */
export function answerHeads(env: Env, head: () => string | null) {
  const previous = env.boat.execResult;
  env.boat.execResult = (script) => {
    if (!script.includes("BOAT_HEAD")) return previous(script);
    const current = head();
    return current === null ? { exitCode: 1, stdout: "", stderr: "no sandbox" } : { exitCode: 0, stdout: headsOutput(current), stderr: "" };
  };
}

/** An idle, reported push task its lead runs from `home`, with a sandbox and a checkout. */
export async function insertShipTask(env: Env, id: string, home: string, title = "Sticky header") {
  const { task } = await env.service.launchTask({ title, role: "implement", brief: "Do it." }, 5_000);
  const finishedAt = new Date(Date.now() - 120_000).toISOString();
  return env.store.insert({
    ...task, id, title, status: "idle", error: null, delivery: "push", orchestratorThreadId: home, threadId: null,
    sandboxId: `bx_${id}`, repoPath: "/home/user/work/web", baseBranch: "main", branch: "boat/sticky-header",
    finishedAt, notifiedAt: new Date(Date.now() - 90_000).toISOString(),
  });
}
