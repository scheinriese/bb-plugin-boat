// A project's own checks change only when the owner approves a proposal
// (docs/team/SPEC.md §5.12, src/check-proposals.ts): anyone proposes, the
// owner hears of it with the exact commands, and only a consent minted for
// exactly that proposal (its id and hash), by a UI handler or from their words
// in the chief's chat, applies it. A new proposal voids an approval of the old.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type Database from "better-sqlite3";
import type { OwnerConsent } from "../contract-consent.ts";
import { CheckProposals, checkProposalViews, checksHoldMs, fenced, proposalHash, setChecksHoldForTests } from "../src/check-proposals.ts";
import { chiefConsent, heardFromOwner, ownerHandler } from "../src/owner-consent.ts";
import { ProjectStore } from "../src/projects.ts";
import { TaskStore } from "../src/store.ts";

const UNIT = { name: "unit", command: "pnpm test:unit" };
const E2E = { name: "e2e", command: "pnpm e2e --grep 'tag pill'" };

function setup() {
  const db = new DatabaseSync(":memory:");
  for (const statement of TaskStore.migrations()) db.exec(statement);
  const handle = () => db as unknown as Database.Database;
  const projects = new ProjectStore(handle);
  projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }], delivery: "push" });
  const notices: { title: string; body: string }[] = [];
  const told: string[] = [];
  const team = { chief: "Nora" as string | null };
  const proposals = new CheckProposals({
    db: handle,
    projects,
    notify: async (notice) => { notices.push(notice); },
    tellChief: async (text) => {
      if (team.chief) told.push(text);
      return team.chief;
    },
    changed() {},
    warn() {},
  });
  return { db, projects, proposals, notices, told, team };
}

/** The owner's tap, as the approveChecks UI handler mints it. */
const tap = (subject: Extract<OwnerConsent["subject"], { kind: "checks" }>) =>
  ownerHandler("approveChecks", (_input: unknown, owner) => owner.consent(subject))({});
/** The owner's words in the chief's chat, as team_owner_approve mints them after checking the message. */
const words = (subject: Extract<OwnerConsent["subject"], { kind: "checks" }>) =>
  chiefConsent(heardFromOwner({ threadId: "home-chief", messageId: "msg_1", text: "Approve checks for Web app", at: Date.now() }), subject);
const subjectOf = (proposal: { projectId: string; id: string; hash: string }) => ({ kind: "checks" as const, projectId: proposal.projectId, proposalId: proposal.id, hash: proposal.hash });

test("anyone proposes checks; nothing changes, and the owner hears of it with the exact commands", async () => {
  const e = setup();
  const proposal = await e.proposals.propose("web", [UNIT, E2E], "thr_lead");
  assert.equal(e.projects.get("web")?.checks, undefined, "nothing changes");
  assert.deepEqual(e.proposals.pending("web"), proposal);
  assert.deepEqual([proposal.checks, proposal.fromThreadId, proposal.hash], [[UNIT, E2E], "thr_lead", proposalHash("web", [UNIT, E2E])]);
  // In the chief's chat: the exact commands in a block, what it runs now, and that only the owner applies them.
  assert.equal(e.told.length, 1);
  assert.ok(e.told[0]!.includes("```\nunit: pnpm test:unit\ne2e: pnpm e2e --grep 'tag pill'\n```"), e.told[0]);
  assert.match(e.told[0]!, /^\[boat\] Checks proposed for Web app \(web\), waiting for the owner's approval:/);
  assert.match(e.told[0]!, /Its checks now: the approved commit's package\.json scripts\./);
  assert.match(e.told[0]!, /Only the owner applies them: a tap in the tray, or their own message here, "Approve checks for Web app"/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(e.notices.at(-1), {
    title: "Checks proposed for Web app",
    body: "unit (pnpm test:unit), e2e (pnpm e2e --grep 'tag pill'). Nothing changes until you approve them: in the tray, or tell Nora \"Approve checks for Web app\".",
  });
  // A command with backticks gets a fence longer than any run of them; with Team off, Your move is where it waits.
  assert.equal(fenced(["a: echo ``x``"]), "```\na: echo ``x``\n```");
  assert.equal(fenced(["a: echo ```x```"]), "````\na: echo ```x```\n````");
  e.team.chief = null;
  await e.proposals.propose("web", [{ name: "unit", command: "echo `date`" }], null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(e.notices.at(-1)!.body, /Nothing changes until you approve them in Your move \(Team\)\.$/);
  // The view the tray and Your move show: the commands, and what they replace.
  assert.deepEqual(checkProposalViews({ checkProposals: e.proposals, projects: e.projects }).map((view) => [view.projectName, view.checks, view.current]), [["Web app", [{ name: "unit", command: "echo `date`" }], []]]);
  // Refused: the same checks it has, malformed ones, a project that isn't there.
  await e.proposals.propose("web", [UNIT], null);
  e.proposals.approve(e.proposals.pending("web")!.id, e.proposals.pending("web")!.hash, tap(subjectOf(e.proposals.pending("web")!)));
  await assert.rejects(e.proposals.propose("web", [UNIT], null), /Those are already Web app's checks: nothing to propose/);
  await assert.rejects(e.proposals.propose("web", [{ name: "two words", command: "x" }], null));
  await assert.rejects(e.proposals.propose("nope", [UNIT], null), /There is no project nope/);
});

test("only the owner's consent to exactly that proposal applies it: a tap or their words in the chief's chat, never anything built", async () => {
  const e = setup();
  const proposal = await e.proposals.propose("web", [UNIT, E2E], "thr_lead");
  // Nothing an agent could build: a plain object, a copy of a real consent, a consent for something else.
  const forged = { id: "oc_x", channel: "bb-ui", via: "approveChecks", subject: subjectOf(proposal), at: new Date().toISOString(), words: null } as OwnerConsent;
  assert.throws(() => e.proposals.approve(proposal.id, proposal.hash, forged), /Only the owner's tap in bb can approve this/);
  assert.throws(() => e.proposals.approve(proposal.id, proposal.hash, structuredClone(tap(subjectOf(proposal)))), /Only the owner's tap in bb can approve this/);
  assert.throws(() => e.proposals.approve(proposal.id, proposal.hash, tap({ ...subjectOf(proposal), projectId: "billing" })), /This approval was for something else/);
  // A stale id or hash (what the tap saw isn't what's waiting).
  assert.throws(() => e.proposals.approve("cp_other", proposal.hash, tap(subjectOf(proposal))), /changed or withdrawn since they were shown/);
  assert.throws(() => e.proposals.approve(proposal.id, proposalHash("web", [UNIT]), tap(subjectOf(proposal))), /changed or withdrawn/);
  assert.equal(e.projects.get("web")?.checks, undefined);
  // A tap minted for it applies exactly it, once.
  const consent = tap(subjectOf(proposal));
  const saved = e.proposals.approve(proposal.id, proposal.hash, consent);
  assert.deepEqual([saved.checks, e.projects.get("web")?.checks, e.proposals.pending("web")], [[UNIT, E2E], [UNIT, E2E], null]);
  assert.ok(e.projects.get("web")?.checksAt);
  assert.throws(() => e.proposals.approve(proposal.id, proposal.hash, consent), /changed or withdrawn/);
  // The owner's words in the chief's chat, minted for it, likewise.
  const back = await e.proposals.propose("web", [], null);
  e.proposals.approve(back.id, back.hash, words(subjectOf(back)));
  assert.equal(e.projects.get("web")?.checks, undefined, "back to package.json's");
});

test("a new proposal replaces the one waiting: an approval of the old one never applies the new one", async () => {
  const e = setup();
  const first = await e.proposals.propose("web", [UNIT, E2E], "thr_lead");
  const approved = tap(subjectOf(first));
  const second = await e.proposals.propose("web", [{ name: "unit", command: "true" }], "thr_lead");
  assert.deepEqual(e.proposals.list().map((proposal) => proposal.id), [second.id], "one per project");
  assert.throws(() => e.proposals.approve(first.id, first.hash, approved), /changed or withdrawn since they were shown/);
  assert.throws(() => e.proposals.approve(second.id, second.hash, approved), /This approval was for something else/);
  // The same commands proposed again are a new proposal too: a new id and a later time.
  const again = await e.proposals.propose("web", [{ name: "unit", command: "true" }], null);
  assert.notEqual(again.id, second.id);
  assert.throws(() => e.proposals.approve(second.id, second.hash, tap(subjectOf(second))), /changed or withdrawn/);
  assert.equal(e.projects.get("web")?.checks, undefined);
  // Not now: withdrawn, nothing changes, and a tap on it finds nothing.
  assert.equal(e.proposals.decline(again.id)?.id, again.id);
  assert.equal(e.proposals.decline(again.id), null);
  assert.throws(() => e.proposals.approve(again.id, again.hash, tap(subjectOf(again))), /changed or withdrawn/);
  assert.equal(e.projects.get("web")?.checks, undefined);
});

test("a proposal for a project that's gone, or made before the project was added again, doesn't count", async () => {
  const e = setup();
  const proposal = await e.proposals.propose("web", [UNIT], null);
  e.projects.delete("web");
  assert.deepEqual(e.proposals.list(), []);
  assert.throws(() => e.proposals.approve(proposal.id, proposal.hash, tap(subjectOf(proposal))), /changed or withdrawn/);
  // Added again under its id: a new project, which that proposal never was for.
  await new Promise((resolve) => setTimeout(resolve, 2));
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }], delivery: "push" });
  assert.equal(e.proposals.pending("web"), null);
  // A stored proposal that doesn't read as one (its hash isn't its checks') counts for nothing.
  const fresh = await e.proposals.propose("web", [UNIT], null);
  e.db.prepare(`UPDATE auto_ship_state SET value = ? WHERE key = ?`).run(JSON.stringify({ ...fresh, checks: [{ name: "unit", command: "true" }] }), "checks-proposal:web");
  assert.equal(e.proposals.pending("web"), null);
});

test("the owner's tap applies the proposal after a 30-second hold, with an always-sent notice and Cancel; a replacement voids it", async (t) => {
  assert.equal(checksHoldMs(), 30_000, "30 seconds outside tests");
  setChecksHoldForTests(40);
  t.after(() => setChecksHoldForTests(30_000));
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const e = setup();
  const proposal = await e.proposals.propose("web", [UNIT, E2E], "thr_lead");
  // Checked now, as approve checks it: anything but a minted consent for exactly it is refused.
  assert.throws(() => e.proposals.hold(proposal.id, proposal.hash, structuredClone(tap(subjectOf(proposal)))), /Only the owner's tap in bb can approve this/);
  assert.throws(() => e.proposals.hold(proposal.id, proposalHash("web", [UNIT]), tap(subjectOf(proposal))), /changed or withdrawn/);
  const consent = tap(subjectOf(proposal));
  const held = e.proposals.hold(proposal.id, proposal.hash, consent);
  assert.equal(e.proposals.heldUntil(proposal.id), held.until);
  assert.deepEqual(e.proposals.hold(proposal.id, proposal.hash, consent), held, "a second tap is the same hold");
  assert.equal(checkProposalViews({ checkProposals: e.proposals, projects: e.projects })[0]?.heldUntil, held.until);
  await sleep(0);
  assert.deepEqual(e.notices.at(-1), { title: "Checks for Web app apply in 0 s", body: "unit (pnpm test:unit), e2e (pnpm e2e --grep 'tag pill'). If that wasn't you, Cancel it in the tray." });
  assert.equal(e.projects.get("web")?.checks, undefined, "nothing changes in the hold");
  await sleep(80);
  assert.deepEqual([e.projects.get("web")?.checks, e.proposals.pending("web"), e.proposals.heldUntil(proposal.id)], [[UNIT, E2E], null, null]);
  // Cancel in the hold: nothing changes, and the proposal stays waiting.
  const next = await e.proposals.propose("web", [UNIT], null);
  e.proposals.hold(next.id, next.hash, tap(subjectOf(next)));
  assert.equal(e.proposals.cancel(next.id), true);
  assert.equal(e.proposals.cancel(next.id), false);
  await sleep(80);
  assert.deepEqual([e.projects.get("web")?.checks, e.proposals.pending("web")?.id], [[UNIT, E2E], next.id]);
  // Replaced in the hold: the new proposal is never applied by the old tap.
  e.proposals.hold(next.id, next.hash, tap(subjectOf(next)));
  const replacement = await e.proposals.propose("web", [{ name: "unit", command: "true" }], "thr_lead");
  assert.equal(e.proposals.heldUntil(next.id), null);
  await sleep(80);
  assert.deepEqual([e.projects.get("web")?.checks, e.proposals.pending("web")?.id], [[UNIT, E2E], replacement.id]);
  // Withdrawn in the hold: likewise.
  e.proposals.hold(replacement.id, replacement.hash, tap(subjectOf(replacement)));
  e.proposals.decline(replacement.id);
  await sleep(80);
  assert.deepEqual([e.projects.get("web")?.checks, e.proposals.pending("web")], [[UNIT, E2E], null]);
  // The owner's words in the chief's chat apply at once, a tap's hold on the same proposal included.
  const last = await e.proposals.propose("web", [UNIT], null);
  e.proposals.hold(last.id, last.hash, tap(subjectOf(last)));
  e.proposals.approve(last.id, last.hash, words(subjectOf(last)));
  assert.deepEqual([e.projects.get("web")?.checks, e.proposals.heldUntil(last.id)], [[UNIT], null]);
});
