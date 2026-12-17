// A project's own checks change only when the owner approves a proposal in
// their own words in the chief's chat (docs/team/SPEC.md §5.12, §5.13,
// src/check-proposals.ts): anyone proposes; the owner hears of it with its id
// and exact commands; only a chief-chat consent minted for exactly that
// proposal (its project, id and hash) applies it. Each id names one content,
// ever, so an edit or a replacement has an id the owner hasn't seen.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type Database from "better-sqlite3";
import type { OwnerConsent } from "../contract-consent.ts";
import { CheckProposals, checkProposalViews, fenced, PROPOSAL_ID, proposalHash, setProposalIdDigitsForTests, type CheckProposal } from "../src/check-proposals.ts";
import { chiefConsent, heardFromOwner, ownerHandler } from "../src/owner-consent.ts";
import { ProjectStore } from "../src/projects.ts";
import { TaskStore } from "../src/store.ts";

const UNIT = { name: "unit", command: "pnpm test:unit" };
const E2E = { name: "e2e", command: "pnpm e2e --grep 'tag pill'" };
/** A check as a proposal holds it: in the repo it names, else the project's first. */
const inRepo = (check: { name: string; command: string }, repo = "acme/web") => ({ ...check, repo });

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

type ChecksSubject = Extract<OwnerConsent["subject"], { kind: "checks" }>;
const subjectOf = (proposal: Pick<CheckProposal, "projectId" | "id" | "hash">): ChecksSubject => ({ kind: "checks", projectId: proposal.projectId, proposalId: proposal.id, hash: proposal.hash });
/** The owner's words in the chief's chat, as team_owner_approve mints them after checking the message. */
const words = (subject: ChecksSubject) =>
  chiefConsent(heardFromOwner({ threadId: "home-chief", messageId: "msg_1", text: `Approve checks ${subject.proposalId}`, at: Date.now() }), subject);
/** A tap's consent, as a UI handler would mint it: no handler mints one for checks, and none counts. */
const tap = (subject: ChecksSubject) => ownerHandler("approveChecks", (_input: unknown, owner) => owner.consent(subject))({});
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("anyone proposes checks; nothing changes, and the owner hears of it with its id and the exact commands", async () => {
  const e = setup();
  const proposal = await e.proposals.propose("web", [UNIT, E2E], "thr_lead");
  assert.equal(e.projects.get("web")?.checks, undefined, "nothing changes");
  assert.deepEqual(e.proposals.pending("web"), proposal);
  // Its id: c_ and the start of the hash of its project and exact commands.
  assert.equal(proposal.hash, proposalHash("web", [inRepo(UNIT), inRepo(E2E)]));
  // Each check runs in the repo it names: none named, the project's first.
  assert.deepEqual(proposal.checks, [inRepo(UNIT), inRepo(E2E)]);
  assert.equal(proposal.id, `c_${proposal.hash.slice(0, 6)}`);
  assert.match(proposal.id, PROPOSAL_ID);
  assert.deepEqual(e.proposals.get(proposal.id.toUpperCase()), proposal, "named in any case");
  // In the chief's chat: its id, the exact commands in a block, what it runs now, and the words that apply it.
  assert.equal(e.told.length, 1);
  assert.match(e.told[0]!, new RegExp(`^\\[boat\\] Checks proposed for Web app \\(web\\), waiting for the owner's approval: proposal ${proposal.id}\\.`));
  assert.ok(e.told[0]!.includes("```\nunit in acme/web: pnpm test:unit\ne2e in acme/web: pnpm e2e --grep 'tag pill'\n```"), e.told[0]);
  assert.match(e.told[0]!, /Its checks now: the approved commit's package\.json scripts\./);
  assert.ok(e.told[0]!.includes(`with their own message here naming this proposal: "Approve checks ${proposal.id}"`));
  assert.match(e.told[0]!, /A project name alone never approves checks, and a proposal changed since has another id/);
  await tick();
  assert.deepEqual(e.notices.at(-1), {
    title: `Checks proposed for Web app (${proposal.id})`,
    body: `unit in acme/web (pnpm test:unit), e2e in acme/web (pnpm e2e --grep 'tag pill'). Nothing changes until you tell Nora "Approve checks ${proposal.id}".`,
  });
  // A command with a run of backticks gets a longer fence; with Team off, the notice names the chief's chat.
  assert.equal(fenced(["a: echo ``x``"]), "```\na: echo ``x``\n```");
  assert.equal(fenced(["a: echo ```x```"]), "````\na: echo ```x```\n````");
  e.team.chief = null;
  const off = await e.proposals.propose("web", [{ name: "unit", command: "echo `date`" }], null);
  await tick();
  assert.equal(e.notices.at(-1)!.body, `unit in acme/web (echo \`date\`). Nothing changes until you say "Approve checks ${off.id}" in the chief's chat (Team).`);
  // The view the tray and Your move show: its id, the commands, and what they replace.
  assert.deepEqual(checkProposalViews({ checkProposals: e.proposals, projects: e.projects }).map((view) => [view.id, view.projectName, view.checks, view.current]), [[off.id, "Web app", [{ name: "unit", command: "echo `date`", repo: "acme/web" }], []]]);
  // Refused: the same checks it has, malformed ones, a project that isn't there.
  const unit = await e.proposals.propose("web", [UNIT], null);
  e.proposals.approve(unit.id, unit.hash, words(subjectOf(unit)));
  await assert.rejects(e.proposals.propose("web", [UNIT], null), /Those are already Web app's checks: nothing to propose/);
  await assert.rejects(e.proposals.propose("web", [{ name: "two words", command: "x" }], null));
  await assert.rejects(e.proposals.propose("nope", [UNIT], null), /There is no project nope/);
});

test("each id names one content, ever: the same commands keep their id, and other commands never get an id shown for something else", async (t) => {
  // One hex digit, so ids collide within a few proposals (six in use: a match takes ~16 million tries, which an agent could make).
  setProposalIdDigitsForTests(1);
  t.after(() => setProposalIdDigitsForTests(6));
  const e = setup();
  const seen = new Map<string, string>();
  const made: CheckProposal[] = [];
  for (let i = 0; i < 40; i++) {
    const proposal = await e.proposals.propose("web", [{ name: "unit", command: `pnpm test:unit --shard ${i}` }], "thr_lead");
    made.push(proposal);
    assert.ok(`c_${proposal.hash}`.startsWith(proposal.id), "the start of its own hash");
    assert.equal(seen.get(proposal.id) ?? proposal.hash, proposal.hash, `${proposal.id} names one content`);
    seen.set(proposal.id, proposal.hash);
  }
  assert.ok(made.some((proposal) => proposal.id.length > 3), "a collision took a longer id");
  assert.equal(new Set(made.map((proposal) => proposal.id)).size, 40, "forty contents, forty ids");
  // The same commands proposed again: the same id (it names the same content).
  const again = await e.proposals.propose("web", made[0]!.checks, null);
  assert.equal(again.id, made[0]!.id);
  // An approval of an earlier proposal never applies the one waiting now, whatever its id starts with.
  const waiting = await e.proposals.propose("web", [{ name: "unit", command: "true" }], "thr_lead");
  for (const old of made.slice(1)) {
    assert.notEqual(old.id, waiting.id);
    assert.throws(() => e.proposals.approve(old.id, old.hash, words(subjectOf(old))), /no proposal .* is waiting/);
    assert.throws(() => e.proposals.approve(old.id, waiting.hash, words(subjectOf(waiting))));
  }
  assert.equal(e.projects.get("web")?.checks, undefined);
});

test("only the owner's own words in the chief's chat, minted for exactly that proposal, apply it: never a tap, a copy or anything built", async () => {
  const e = setup();
  const proposal = await e.proposals.propose("web", [UNIT, E2E], "thr_lead");
  // A UI handler's consent (any bb client can call one): never, even minted for exactly it.
  assert.throws(() => e.proposals.approve(proposal.id, proposal.hash, tap(subjectOf(proposal))), /only the owner's own words in the chief's chat apply a project's checks/);
  // Nothing an agent could build: a plain object, a copy of a real consent, one for something else.
  const forged = { id: "oc_x", channel: "chief-chat", via: "team_owner_approve", subject: subjectOf(proposal), at: new Date().toISOString(), words: null } as OwnerConsent;
  assert.throws(() => e.proposals.approve(proposal.id, proposal.hash, forged), /Only the owner's tap in bb can approve this/);
  assert.throws(() => e.proposals.approve(proposal.id, proposal.hash, structuredClone(words(subjectOf(proposal)))), /Only the owner's tap in bb can approve this/);
  assert.throws(() => e.proposals.approve(proposal.id, proposal.hash, words({ ...subjectOf(proposal), projectId: "billing" })), /This approval was for something else/);
  // An id or hash that isn't the one waiting.
  assert.throws(() => e.proposals.approve("c_000000", proposal.hash, words(subjectOf(proposal))), /no proposal c_000000 is waiting/);
  assert.throws(() => e.proposals.approve(proposal.id, proposalHash("web", [inRepo(UNIT)]), words(subjectOf(proposal))), /no proposal .* is waiting/);
  assert.equal(e.projects.get("web")?.checks, undefined);
  // Their words, minted for it: exactly it, once.
  const consent = words(subjectOf(proposal));
  const saved = e.proposals.approve(proposal.id, proposal.hash, consent);
  assert.deepEqual([saved.checks, e.projects.get("web")?.checks, e.proposals.pending("web")], [[inRepo(UNIT), inRepo(E2E)], [inRepo(UNIT), inRepo(E2E)], null]);
  assert.ok(e.projects.get("web")?.checksAt);
  assert.throws(() => e.proposals.approve(proposal.id, proposal.hash, consent), /no proposal .* is waiting/);
  // Back to package.json's, likewise.
  const back = await e.proposals.propose("web", [], null);
  e.proposals.approve(back.id, back.hash, words(subjectOf(back)));
  assert.equal(e.projects.get("web")?.checks, undefined);
});

test("a new proposal replaces the one waiting, with another id: an approval of the old one never applies it; withdrawing changes nothing", async () => {
  const e = setup();
  const first = await e.proposals.propose("web", [UNIT, E2E], "thr_lead");
  const approved = words(subjectOf(first));
  const second = await e.proposals.propose("web", [{ name: "unit", command: "true" }], "thr_lead");
  assert.notEqual(second.id, first.id);
  assert.deepEqual(e.proposals.list().map((proposal) => proposal.id), [second.id], "one per project");
  assert.throws(() => e.proposals.approve(first.id, first.hash, approved), /no proposal .* is waiting/);
  assert.throws(() => e.proposals.approve(second.id, second.hash, approved), /This approval was for something else/);
  assert.equal(e.projects.get("web")?.checks, undefined);
  // Withdrawn: nothing changes, and its id finds nothing.
  assert.equal(e.proposals.withdraw("web")?.id, second.id);
  assert.equal(e.proposals.withdraw("web"), null);
  assert.equal(e.proposals.get(second.id), null);
  assert.throws(() => e.proposals.approve(second.id, second.hash, words(subjectOf(second))), /no proposal .* is waiting/);
  assert.equal(e.projects.get("web")?.checks, undefined);
});

test("a proposal for a project that's gone, made before it was added again, or whose id doesn't name it, doesn't count", async () => {
  const e = setup();
  const proposal = await e.proposals.propose("web", [UNIT], null);
  e.projects.delete("web");
  assert.deepEqual(e.proposals.list(), []);
  assert.throws(() => e.proposals.approve(proposal.id, proposal.hash, words(subjectOf(proposal))), /no proposal .* is waiting/);
  // Added again under its id: a new project, which that proposal never was for.
  await new Promise((resolve) => setTimeout(resolve, 2));
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }], delivery: "push" });
  assert.equal(e.proposals.pending("web"), null);
  // A stored proposal that doesn't read as one: its checks aren't its hash's, or its id names other content.
  const fresh = await e.proposals.propose("web", [UNIT], null);
  const write = (value: object) => e.db.prepare(`UPDATE auto_ship_state SET value = ? WHERE key = ?`).run(JSON.stringify(value), "checks-proposal:web");
  write({ ...fresh, checks: [{ name: "unit", command: "true" }] });
  assert.equal(e.proposals.pending("web"), null);
  const other = proposalHash("web", [{ name: "unit", command: "true" }]);
  write({ ...fresh, checks: [{ name: "unit", command: "true" }], hash: other });
  assert.equal(e.proposals.pending("web"), null, "its id was shown for other commands");
});

test("each check names the repo it runs in: the first one unless it says another of the project's; the mapping is part of its id and what the owner approves", async () => {
  const e = setup();
  e.projects.save({ id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }, { repo: "Acme/Docs", baseBranch: "main" }], delivery: "push" });
  // Unnamed: the project's first repo, never every repo.
  const first = await e.proposals.propose("web", [UNIT], null);
  assert.deepEqual(first.checks, [inRepo(UNIT)]);
  // Named: that repo, whatever its case, stored as one spelling.
  const docs = await e.proposals.propose("web", [{ ...UNIT, repo: "ACME/docs" }], null);
  assert.deepEqual(docs.checks, [inRepo(UNIT, "acme/docs")]);
  // The same commands in another repo: another hash and id, so words naming the first never apply it.
  assert.notEqual(docs.hash, first.hash);
  assert.notEqual(docs.id, first.id);
  assert.notEqual(proposalHash("web", [inRepo(UNIT)]), proposalHash("web", [inRepo(UNIT, "acme/docs")]));
  assert.notEqual(proposalHash("web", [inRepo(UNIT)]), proposalHash("web", [UNIT]), "a check for every repo (approved before checks named theirs) isn't one for the first");
  assert.throws(() => e.proposals.approve(docs.id, first.hash, words(subjectOf(first))), /no proposal .* is waiting/);
  assert.throws(() => e.proposals.approve(docs.id, docs.hash, words(subjectOf(first))), /This approval was for something else/);
  // The owner hears where each runs.
  assert.ok(e.told.at(-1)!.includes("```\nunit in acme/docs: pnpm test:unit\n```"), e.told.at(-1));
  // A repo that isn't the project's, or isn't a repo, is refused; nothing waits for it.
  await assert.rejects(e.proposals.propose("web", [{ ...UNIT, repo: "acme/billing" }], null), /acme\/billing isn't one of Web app's repos \(acme\/web, Acme\/Docs\)/);
  await assert.rejects(e.proposals.propose("web", [{ ...UNIT, repo: "not a repo" }], null));
  assert.equal(e.proposals.pending("web")?.id, docs.id);
  // Applied: the project's checks name their repos, and the same mapping again is nothing to propose.
  const project = e.proposals.approve(docs.id, docs.hash, words(subjectOf(docs)));
  assert.deepEqual(project.checks, [inRepo(UNIT, "acme/docs")]);
  await assert.rejects(e.proposals.propose("web", [{ ...UNIT, repo: "acme/docs" }], null), /Those are already Web app's checks/);
  // Moving it to the first repo is a change, with its own id.
  const moved = await e.proposals.propose("web", [UNIT], null);
  assert.equal(moved.id, first.id, "the same content keeps its id");
  assert.deepEqual(checkProposalViews({ checkProposals: e.proposals, projects: e.projects }).map((view) => [view.checks, view.current]), [[[inRepo(UNIT)], [inRepo(UNIT, "acme/docs")]]]);
});
