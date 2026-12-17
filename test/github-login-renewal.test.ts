// A sandbox's GitHub login runs out after about 8 hours, and boat.dev puts a
// fresh one in only at a start or a resume (`boat env upgrade` leaves a
// sandbox already on its environment's latest version alone). A ship renews
// an expired login with one stop and resume of the sandbox where that's safe,
// then pushes exactly what it would have; otherwise it says exactly what fixes
// it, naming the sandbox. No token ever appears: the plugin only learns
// whether GitHub accepts the login, and until when.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OrchestratorProject } from "../src/projects.ts";
import { BoatError } from "../src/providers/boat/cli.ts";
import { TaskError } from "../src/service.ts";
import { reviewedHeads } from "../src/team/consent.ts";
import { makeService } from "./fakes.ts";

const PROJECT: OrchestratorProject = {
  id: "web",
  name: "Web",
  repos: [{ repo: "acme/web", baseBranch: "main" }],
  environment: "web",
  snapshot: null,
  protocolPath: null,
  workerMode: "boat",
  delivery: "push",
  source: "boat",
  protectedBranches: [],
  instructions: "",
  bbProjectId: null,
};
const REPORT = "Done.\n=== REPORT ===\nSTATUS: done\n=== END REPORT ===";
const EXPIRED = { valid: false, expiresAt: null };
const fresh = () => ({ valid: true, expiresAt: new Date(Date.now() + 8 * 3_600_000).toISOString() });
/** Fake token shapes: none of them may show up anywhere the user or an agent reads. */
const TOKEN = /gh[opsu]_|github_pat_|x-access-token|Authorization:/i;

/** A finished push task in its own sandbox, its login expired since. */
async function finishedTask() {
  const env = makeService();
  env.boat.limitsValue.maxActiveSandboxes = 10;
  const { task } = await env.service.launchTask({ title: "x", role: "implement", brief: "Do it.", repo: "acme/web", orchestratorThreadId: "thr_orch", project: PROJECT }, 5_000);
  env.boat.finish(task.conversationId!, REPORT);
  await env.service.sweep();
  env.boat.login = EXPIRED;
  const sandboxId = env.store.get(task.id)!.sandboxId!;
  /** The sandbox's stops and resumes from here on. */
  const mark = env.boat.calls.length;
  const lifecycle = () => env.boat.calls.slice(mark).filter((call) => call.startsWith(`stop ${sandboxId}`) || call.startsWith(`resume ${sandboxId}`));
  return { env, task, sandboxId, lifecycle };
}

function readable(env: ReturnType<typeof makeService>, taskId: string, error?: TaskError): string {
  return [error?.message, error?.hint, ...env.store.events(taskId, 500).map((event) => event.text)].filter(Boolean).join("\n");
}

test("a ship renews an expired GitHub login with one stop and resume of the sandbox, then pushes once", async () => {
  const { env, task, sandboxId, lifecycle } = await finishedTask();
  // boat.dev puts a fresh login in at the resume.
  const resume = env.boat.resume.bind(env.boat);
  env.boat.resume = async (...args: Parameters<typeof resume>) => {
    await resume(...args);
    env.boat.login = fresh();
  };
  const shipped = await env.service.shipTask(task.id, { approval: "test", keepOpen: true });
  assert.equal(shipped.shipped.length, 1);
  const [stop, up, ...more] = lifecycle();
  assert.equal(stop, `stop ${sandboxId}`);
  assert.ok(up?.startsWith(`resume ${sandboxId} `), up);
  assert.deepEqual(more, [], "one stop, one resume");
  assert.equal(env.boat.ships.length, 1, "pushed once");
  assert.deepEqual(env.boat.ships[0]!.targets, [{ path: "/home/user/work/web", baseBranch: "main" }]);
  const events = env.store.events(task.id, 200).map((event) => event.text);
  assert.ok(events.some((text) => text.startsWith(`Stopping and resuming sandbox ${sandboxId} to renew its expired GitHub login`)));
  assert.ok(events.some((text) => new RegExp(`^Renewed the sandbox's GitHub login with a stop and resume of sandbox ${sandboxId} \\(it runs out at \\d\\d:\\d\\d UTC\\)`).test(text)));
  assert.doesNotMatch(readable(env, task.id), TOKEN);
});

test("a ship with a valid login leaves the sandbox alone", async () => {
  const { env, task, lifecycle } = await finishedTask();
  env.boat.login = fresh();
  await env.service.shipTask(task.id, { approval: "test", keepOpen: true });
  assert.deepEqual(lifecycle(), []);
  assert.equal(env.boat.ships.length, 1);
});

test("when a stop could cut work off or cost a paid start, the ship doesn't renew: it names the sandbox and the commands, and pushes nothing", async () => {
  const cases: { what: RegExp; arrange: (env: ReturnType<typeof makeService>, sandboxId: string) => void }[] = [
    {
      what: /processes are still working in it/,
      arrange: (env, sandboxId) => {
        env.boat.processSamples.set(sandboxId, { live: true, sampledAt: new Date().toISOString(), processes: [{ pid: 4242, command: "node build.js", cpuPercent: 90, memoryMb: 300, commandId: null }] });
      },
    },
    {
      what: /no included boat start is left for the resume/,
      arrange: (env) => {
        Object.assign(env.boat.limitsValue, { startsLeftToday: 0, startsLeftThisHour: 0, extraStartsEnabled: false });
      },
    },
    {
      what: /the resume could be a paid extra start, and Harbormaster never starts one on its own/,
      arrange: (env) => {
        Object.assign(env.boat.limitsValue, { startsLeftToday: 0, startsLeftThisHour: 0, nextStartDollars: 0.25 });
      },
    },
  ];
  for (const { what, arrange } of cases) {
    const { env, task, sandboxId, lifecycle } = await finishedTask();
    arrange(env, sandboxId);
    let caught: TaskError | undefined;
    await assert.rejects(env.service.shipTask(task.id, { approval: "test" }), (error: unknown) => {
      caught = error as TaskError;
      return error instanceof TaskError && error.code === "github_token_expired";
    });
    assert.match(caught!.message, new RegExp(`^Task ${task.id}'s sandbox ${sandboxId} has an expired GitHub login \\(boat's GitHub tokens last about 8 hours`));
    assert.match(caught!.message, /so it can't push the approved work\. Harbormaster didn't renew it with a stop and resume of the sandbox: /);
    assert.match(caught!.message, what);
    assert.equal(
      caught!.hint,
      `Stop and resume sandbox ${sandboxId} (\`bb boat sandbox stop ${sandboxId}\`, then \`bb boat sandbox wake ${sandboxId}\`) to give it a fresh login, then ship again. Don't close this task or delete its sandbox: the approved commits exist only there.`,
    );
    assert.deepEqual(lifecycle(), [], `${what}: nothing stopped`);
    assert.equal(env.boat.ships.length, 0, `${what}: nothing pushed`);
    assert.doesNotMatch(readable(env, task.id, caught), TOKEN);
  }
});

test("another task working in the sandbox keeps it running: no renewal, the actionable message instead", async () => {
  const { env, task, sandboxId, lifecycle } = await finishedTask();
  // A review that runs in the same sandbox.
  env.boat.login = fresh();
  const { task: review } = await env.service.launchTask({ ...(await env.service.reviewInput(task.id)), sandbox: "same" }, 5_000);
  assert.equal(env.store.get(review.id)!.status, "running");
  env.boat.login = EXPIRED;
  await assert.rejects(
    env.service.shipTask(task.id, { approval: "test" }),
    (error: unknown) => error instanceof TaskError && error.code === "github_token_expired" && /another task is working in it/.test(error.message) && error.hint!.includes(`\`bb boat sandbox stop ${sandboxId}\``),
  );
  assert.deepEqual(lifecycle(), []);
  assert.equal(env.boat.ships.length, 0);
});

test("a login still expired after the resume, or a resume that fails, ends with what to do and nothing pushed", async () => {
  // boat put no fresh login in.
  {
    const { env, task, sandboxId, lifecycle } = await finishedTask();
    await assert.rejects(
      env.service.shipTask(task.id, { approval: "test" }),
      (error: unknown) => error instanceof TaskError && error.code === "github_token_expired" && /the sandbox still had the old login after the resume/.test(error.message) && error.hint!.includes(`\`bb boat sandbox wake ${sandboxId}\``),
    );
    assert.equal(lifecycle().length, 2, "renewed once, not again");
    assert.equal(env.boat.ships.length, 0);
  }
  // The stop went through; the start didn't.
  {
    const { env, task, sandboxId, lifecycle } = await finishedTask();
    env.boat.resumeError = () => new Error("boat: capacity exhausted in region");
    let caught: TaskError | undefined;
    await assert.rejects(env.service.shipTask(task.id, { approval: "test" }), (error: unknown) => {
      caught = error as TaskError;
      return error instanceof TaskError && error.code === "github_token_expired";
    });
    assert.match(caught!.message, /Harbormaster stopped the sandbox to renew the login, but couldn't start it again: .*capacity exhausted/);
    assert.equal(caught!.hint, `Start it with \`bb boat sandbox wake ${sandboxId}\` (that gives it a fresh login), then ship again. Don't close this task or delete its sandbox: the approved commits exist only there.`);
    assert.equal(lifecycle()[0], `stop ${sandboxId}`);
    assert.equal(env.boat.ships.length, 0);
  }
});

test("a push GitHub refuses on an expired login says which sandbox to stop and resume; it isn't retried", async () => {
  const { env, task, sandboxId, lifecycle } = await finishedTask();
  // The login looked fine before the push and ran out during it.
  env.boat.login = fresh();
  const ship = env.boat.ship.bind(env.boat);
  env.boat.ship = async (...args: Parameters<typeof ship>) => {
    env.boat.login = EXPIRED;
    env.boat.shipError = new BoatError("Couldn't ship /home/user/work/web → main: the push was refused (remote: Invalid username or token).", { code: "ship_push" });
    return ship(...args);
  };
  let caught: TaskError | undefined;
  await assert.rejects(env.service.shipTask(task.id, { approval: "test" }), (error: unknown) => {
    caught = error as TaskError;
    return error instanceof TaskError && error.code === "github_token_expired";
  });
  assert.match(caught!.message, new RegExp(`^Task ${task.id}'s sandbox ${sandboxId} has an expired GitHub login .*, so GitHub refused the ship's push and nothing was pushed\\.$`));
  assert.match(caught!.hint ?? "", new RegExp(`\`bb boat sandbox stop ${sandboxId}\`, then \`bb boat sandbox wake ${sandboxId}\``));
  assert.equal(env.boat.ships.length, 1, "one push, no retry");
  assert.deepEqual(lifecycle(), [], "the approval's last word was spent on that push: no stop and resume after it");
  // Any other refusal reads as before.
  env.boat.login = fresh();
  env.boat.ship = ship;
  await assert.rejects(env.service.shipTask(task.id, { approval: "test" }), (error: unknown) => error instanceof TaskError && error.code === "ship_push" && /Invalid username or token/.test(error.message));
});

const BUSY_BUILD = { live: true, sampledAt: new Date().toISOString(), processes: [{ pid: 4242, command: "node build.js", cpuPercent: 90, memoryMb: 300, commandId: null }] };
const IDLE = { live: true, sampledAt: new Date().toISOString(), processes: [] };

test("a process reading that fails, or isn't live, never lets a renewal stop the sandbox", async () => {
  const cases: { what: string; read: () => Promise<typeof IDLE> }[] = [
    { what: "the read throws", read: async () => { throw new Error("boat ps: timed out"); } },
    { what: "a stored sample", read: async () => ({ ...IDLE, live: false as never }) },
    { what: "live not said", read: async () => ({ ...IDLE, live: null as never }) },
  ];
  for (const { what, read } of cases) {
    const { env, task, sandboxId, lifecycle } = await finishedTask();
    env.boat.processes = read;
    let caught: TaskError | undefined;
    await assert.rejects(env.service.shipTask(task.id, { approval: "test" }), (error: unknown) => {
      caught = error as TaskError;
      return error instanceof TaskError && error.code === "github_token_expired";
    });
    assert.match(caught!.message, /Harbormaster didn't renew it with a stop and resume of the sandbox: Harbormaster couldn't read what runs in it, so it can't tell that nothing would be cut off\./, what);
    assert.match(caught!.hint ?? "", new RegExp(`\`bb boat sandbox stop ${sandboxId}\`, then \`bb boat sandbox wake ${sandboxId}\``), what);
    assert.deepEqual(lifecycle(), [], `${what}: nothing stopped`);
    assert.equal(env.boat.ships.length, 0, `${what}: nothing pushed`);
  }
});

test("a cached idle reading doesn't hide a build that started since: the renewal reads the processes again and doesn't stop", async () => {
  const { env, task, sandboxId, lifecycle } = await finishedTask();
  env.boat.processSamples.set(sandboxId, IDLE);
  assert.equal(await env.service.processesBusy(sandboxId), "no");
  // A build starts; the idle reading is still cached (processesBusy's callers keep theirs).
  env.boat.processSamples.set(sandboxId, BUSY_BUILD);
  assert.equal(await env.service.processesBusy(sandboxId), "no", "the cache is as it was");
  await assert.rejects(
    env.service.shipTask(task.id, { approval: "test" }),
    (error: unknown) => error instanceof TaskError && error.code === "github_token_expired" && /processes are still working in it/.test(error.message),
  );
  assert.deepEqual(lifecycle(), []);
  assert.equal(env.boat.ships.length, 0);
});

test("work that starts on the sandbox while the renewal reads it keeps the sandbox up", async () => {
  // Another task's turn starts during the process read: the check right before the stop sees it.
  {
    const { env, task, sandboxId, lifecycle } = await finishedTask();
    env.boat.login = fresh();
    const { task: review } = await env.service.launchTask({ ...(await env.service.reviewInput(task.id)), sandbox: "same" }, 5_000);
    env.boat.finish(review.conversationId!, "=== REVIEW ===\nVERDICT: approve\n=== END REVIEW ===");
    await env.service.sweep();
    assert.notEqual(env.store.get(review.id)!.status, "running");
    env.boat.login = EXPIRED;
    env.boat.processes = async () => {
      env.store.update(review.id, { status: "running" });
      return IDLE;
    };
    await assert.rejects(env.service.shipTask(task.id, { approval: "test" }), (error: unknown) => error instanceof TaskError && /another task is working in it/.test(error.message));
    assert.deepEqual(lifecycle(), []);
    assert.equal(env.boat.ships.length, 0);
  }
  // A follow-up on the task itself is on its way: neither the stop nor the push happens.
  {
    const { env, task, lifecycle } = await finishedTask();
    let followup: Promise<unknown> | null = null;
    env.boat.processes = async () => {
      followup ??= env.service.followup(task.id, "One more thing.").catch((error: unknown) => error);
      return IDLE;
    };
    await assert.rejects(env.service.shipTask(task.id, { approval: "test" }), (error: unknown) => error instanceof TaskError && /a turn started on the task/.test(error.message));
    await followup;
    assert.deepEqual(lifecycle(), []);
    assert.equal(env.boat.ships.length, 0);
  }
});

test("someone writing in a task chat while the ship is checked stops it right before the push", async () => {
  const env = makeService({ chat: true });
  env.boat.limitsValue.maxActiveSandboxes = 10;
  const { task } = await env.service.launchTask({ title: "x", role: "implement", brief: "Do it.", repo: "acme/web", orchestratorThreadId: "thr_orch", project: { ...PROJECT, workerMode: "chat" } }, 5_000);
  await env.service.sweep();
  const threadId = env.store.get(task.id)!.threadId!;
  env.chat.finish(threadId, REPORT);
  await env.service.sweep();
  assert.equal(env.store.get(task.id)!.status, "idle");
  await assert.rejects(
    env.service.shipTask(task.id, {
      approval: "test",
      // The user writes in the worker chat while the guard runs; the plugin hasn't seen it yet.
      beforeShip: async () => {
        env.chat.states.get(threadId)!.status = "active";
        return {};
      },
    }),
    (error: unknown) => error instanceof TaskError && error.code === "task_running" && new RegExp(`a turn started on task ${task.id} right before the push, and nothing was pushed`).test(error.message),
  );
  assert.equal(env.boat.ships.length, 0);
  assert.equal(env.store.get(task.id)!.status, "running");
});

test("a chat follow-up that never reached the agent gives the approval back; one that did holds it until its turn ends", async () => {
  const env = makeService({ chat: true });
  env.boat.limitsValue.maxActiveSandboxes = 10;
  const { task } = await env.service.launchTask({ title: "x", role: "implement", brief: "Do it.", repo: "acme/web", orchestratorThreadId: "thr_orch", project: { ...PROJECT, workerMode: "chat" } }, 5_000);
  await env.service.sweep();
  const threadId = env.store.get(task.id)!.threadId!;
  env.chat.finish(threadId, REPORT);
  await env.service.sweep();
  // An approving independent review that recorded the head.
  const head = { path: "/home/user/work/web", head: "a".repeat(40), base: "c".repeat(40), branch: "boat/x", commits: 1 };
  env.store.insert({ ...env.store.get(task.id)!, id: "t_rev", role: "review", parentTaskId: task.id, status: "done", title: "Review" });
  env.store.addEvent(task.id, "review-head", JSON.stringify({ reviewId: "t_rev", heads: [head], reason: null, checks: null }));
  env.store.addEvent(task.id, "review", "Review t_rev: approve");
  assert.equal(reviewedHeads(env.store, task.id).ok, true);
  const send = env.chat.send.bind(env.chat);
  env.chat.send = async () => { throw new Error("bb: the chat is gone"); };
  await assert.rejects(env.service.followup(task.id, "One more thing."), /the chat is gone/);
  assert.equal(env.store.get(task.id)!.status, "idle");
  assert.equal(reviewedHeads(env.store, task.id).ok, true, "nothing was sent: the approval counts again");
  env.chat.send = send;
  await env.service.followup(task.id, "One more thing.");
  assert.equal(env.store.get(task.id)!.status, "running");
  assert.equal(reviewedHeads(env.store, task.id).ok, false, "held while the turn runs");
});

/** A finished task chat's task (push delivery), and its thread. */
async function finishedChatTask() {
  const env = makeService({ chat: true });
  env.boat.limitsValue.maxActiveSandboxes = 10;
  const { task } = await env.service.launchTask({ title: "x", role: "implement", brief: "Do it.", repo: "acme/web", orchestratorThreadId: "thr_orch", project: { ...PROJECT, workerMode: "chat" } }, 5_000);
  await env.service.sweep();
  const threadId = env.store.get(task.id)!.threadId!;
  env.chat.finish(threadId, REPORT);
  await env.service.sweep();
  assert.equal(env.store.get(task.id)!.status, "idle");
  return { env, task, threadId };
}

test("a task chat that can't be read right before the push stops the ship, even while a turn runs there; a later ship goes once it reads idle", async () => {
  const { env, task, threadId } = await finishedChatTask();
  const state = env.chat.state.bind(env.chat);
  await assert.rejects(
    env.service.shipTask(task.id, {
      approval: "test",
      // The user writes in the worker chat, and bb doesn't answer the chat read.
      beforeShip: async () => {
        env.chat.states.get(threadId)!.status = "active";
        env.chat.state = async () => { throw new Error("bb: connection reset"); };
        return {};
      },
    }),
    (error: unknown) =>
      error instanceof TaskError && error.code === "ship_check_failed" && new RegExp(`couldn't read task ${task.id}'s chat right before the push, so it can't tell that no turn runs there, and nothing was pushed`).test(error.message),
  );
  assert.equal(env.boat.ships.length, 0);
  // bb answers again; the turn ends: the next ship goes.
  env.chat.state = state;
  env.chat.finish(threadId, REPORT);
  await env.service.sweep();
  assert.equal(env.store.get(task.id)!.status, "idle");
  const shipped = await env.service.shipTask(task.id, { approval: "test", keepOpen: true });
  assert.equal(shipped.shipped.length, 1);
  assert.equal(env.boat.ships.length, 1);
});

test("a build that starts during the disk trim keeps the sandbox up: the processes are read after the trim, right before the stop", async () => {
  const { env, task, sandboxId, lifecycle } = await finishedTask();
  const order: string[] = [];
  const exec = env.boat.execResult;
  env.boat.execResult = (script) => {
    if (script.includes("fstrim")) {
      order.push("trim");
      // The build starts while the disk is trimmed.
      env.boat.processSamples.set(sandboxId, BUSY_BUILD);
      return { exitCode: 0, stdout: "/: 0 B (0 bytes) trimmed on /dev/vda1\n", stderr: "" };
    }
    return exec(script);
  };
  const processes = env.boat.processes.bind(env.boat);
  env.boat.processes = async (id: string) => {
    order.push("ps");
    return processes(id);
  };
  let caught: TaskError | undefined;
  await assert.rejects(env.service.shipTask(task.id, { approval: "test" }), (error: unknown) => {
    caught = error as TaskError;
    return error instanceof TaskError && error.code === "github_token_expired";
  });
  assert.match(caught!.message, /Harbormaster didn't renew it with a stop and resume of the sandbox: processes are still working in it\./);
  assert.match(caught!.hint ?? "", new RegExp(`\`bb boat sandbox stop ${sandboxId}\`, then \`bb boat sandbox wake ${sandboxId}\``));
  assert.deepEqual(order, ["trim", "ps"], "the process read comes after the trim");
  assert.deepEqual(lifecycle(), [], "nothing stopped");
  assert.equal(env.boat.ships.length, 0);
});

test("a task chat's machine isn't stopped to renew a login: bb's stop runs its own steps after any check", async () => {
  const { env, task } = await finishedChatTask();
  const sandboxId = env.store.get(task.id)!.sandboxId!;
  env.boat.login = EXPIRED;
  let caught: TaskError | undefined;
  await assert.rejects(env.service.shipTask(task.id, { approval: "test" }), (error: unknown) => {
    caught = error as TaskError;
    return error instanceof TaskError && error.code === "github_token_expired";
  });
  assert.match(caught!.message, /Harbormaster didn't renew it with a stop and resume of the sandbox: it runs a task chat, and bb stops those with its own steps after Harbormaster's last check/);
  assert.match(caught!.hint ?? "", new RegExp(`\`bb boat sandbox stop ${sandboxId}\`, then \`bb boat sandbox wake ${sandboxId}\``));
  assert.deepEqual(env.chat.suspended, []);
  assert.equal(env.boat.ships.length, 0);
});
