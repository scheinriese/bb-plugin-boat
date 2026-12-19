// Owner consent for guarded actions through Team: a grant the owner confirmed
// in the tray, scoped to one member, action class and target. Engine-level;
// the plugin-level ship guard is in team-ship-consent.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryStore } from "./fakes.ts";
import { TeamEngine } from "../src/team/engine.ts";
import { findGuardGrant, reportedAt, scopedAskHint, SHIP_ACTION } from "../src/team/consent.ts";
import { CONSENT } from "../src/team/instructions.ts";
import type { Ask, Grant, Member } from "../contract-team.ts";
import { tapAnswer, tapConfirm } from "./owner-tap.ts";

function setup() {
  const store = memoryStore();
  let now = new Date("2026-12-15T09:00:00Z");
  const engine = new TeamEngine(store.team, () => {}, () => now);
  const chief = engine.home(engine.enable(), "home-chief");
  const web = engine.syncLead({ threadId: "home-web", projectId: "web", bbProjectId: "proj_web", projectName: "Web app" });
  const docs = engine.syncLead({ threadId: "home-docs", projectId: "docs", bbProjectId: "proj_docs", projectName: "Docs" });
  return {
    engine,
    chief,
    web,
    docs,
    clock: (at: string) => {
      now = new Date(at);
    },
  };
}

const TASK = "t_1a2b3c4d";
/** When the task's latest turn finished: before every ask below. */
const WORK = "2026-12-15T08:30:00.000Z";

function shipAsk(engine: TeamEngine, member: Member, patch: Record<string, unknown> = {}): Ask {
  return engine.createAsk({
    memberId: member.id,
    verb: "Approve",
    title: "Ship the sticky header",
    unblocks: "Shipping the sticky header to main",
    secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push 2 commits to main. It can't be undone.", tier: "confirm", recommended: false, action: "answer" }],
    scope: { actionClass: SHIP_ACTION, targets: [TASK], members: [member.id], uses: 1, expiresAt: "2026-12-16T09:00:00Z" },
    confirmLabel: "Ship to main",
    ...patch,
  });
}

/** The owner's tray path: choose, open the confirm step, confirm with its token. */
function confirmInTray(engine: TeamEngine, ask: Ask): Ask {
  const chosen = tapAnswer(engine, { askId: ask.id, revision: ask.revision, option: "approve", text: "", surface: "tray" }).ask;
  assert.equal(chosen.state, "confirming");
  const { confirmToken } = engine.openConfirm(chosen.id, chosen.revision);
  return tapConfirm(engine, chosen.id, chosen.revision, confirmToken);
}

const guard = (engine: TeamEngine, memberId: string, patch: Partial<Parameters<typeof findGuardGrant>[1]> = {}) =>
  findGuardGrant(engine, { memberId, actionClass: SHIP_ACTION, target: TASK, reportedAt: WORK, ...patch });

const grantOf = (engine: TeamEngine, ask: Ask): Grant => engine.store.list("grant").find((g) => g.askId === ask.id)!;

test("a grant the owner confirmed in the tray passes the ship guard once and is spent like team_grant_use", () => {
  const { engine, web } = setup();
  const ask = confirmInTray(engine, shipAsk(engine, web));
  const found = guard(engine, web.id);
  assert.ok(found.ok);
  assert.equal(found.ask.id, ask.id);
  // Finding never spends; using does, through the same path as team_grant_use.
  assert.equal(grantOf(engine, ask).usesLeft, 1);
  engine.useGrant(found.grant.id, web.id, SHIP_ACTION, TASK);
  assert.equal(grantOf(engine, ask).usesLeft, 0);
  assert.equal(grantOf(engine, ask).status, "used");
  const ran = engine.effectRan(ask.id, web.id, "Shipped 2 commits to main (abcdef1)");
  assert.ok(ran.after.ranAt);
  // Used up.
  const again = guard(engine, web.id);
  assert.equal(again.ok, false);
  assert.match(!again.ok ? again.reason : "", /used, expired or revoked/);
});

test("a ship that certainly pushed nothing gives its grant's use back: that one spend, once, only while nothing changed since; never past its uses", () => {
  const { engine, web, docs } = setup();
  const ask = confirmInTray(engine, shipAsk(engine, web));
  const spend = () => {
    const used = engine.useGrant(grantOf(engine, ask).id, web.id, SHIP_ACTION, TASK);
    return { grant: used.revision, ask: engine.store.get("ask", ask.id).revision };
  };
  // Nothing spent yet: nothing to give back, never two uses.
  const unspent = { grant: grantOf(engine, ask).revision, ask: engine.store.get("ask", ask.id).revision };
  assert.equal(engine.restoreGrantUse(grantOf(engine, ask).id, web.id, unspent, "dirty"), false);
  assert.equal(grantOf(engine, ask).usesLeft, 1);
  const spent = spend();
  assert.deepEqual([grantOf(engine, ask).usesLeft, grantOf(engine, ask).status], [0, "used"]);
  // Another member's, or a spend it doesn't name: nothing.
  assert.equal(engine.restoreGrantUse(grantOf(engine, ask).id, docs.id, spent, "dirty"), false);
  assert.equal(engine.restoreGrantUse(grantOf(engine, ask).id, web.id, { ...spent, grant: spent.grant - 1 }, "dirty"), false);
  assert.equal(grantOf(engine, ask).usesLeft, 0);
  // That spend: given back, active again, and the ask records it.
  assert.equal(engine.restoreGrantUse(grantOf(engine, ask).id, web.id, spent, "Couldn't ship: it has changes that aren't committed"), true);
  assert.deepEqual([grantOf(engine, ask).usesLeft, grantOf(engine, ask).status], [1, "active"]);
  const events = engine.store.db().prepare("SELECT body FROM team_events WHERE assignment_id=? AND kind='grant-restored'").all(ask.id) as { body: string }[];
  assert.equal(events.length, 1);
  assert.match(events[0]!.body, /changes that aren't committed/);
  // Once: the same spend again gives nothing back.
  assert.equal(engine.restoreGrantUse(grantOf(engine, ask).id, web.id, spent, "dirty"), false);
  assert.equal(grantOf(engine, ask).usesLeft, 1);
  // The guard finds it again, and the same grant ships.
  assert.ok(guard(engine, web.id).ok);
  const again = spend();
  assert.deepEqual([grantOf(engine, ask).usesLeft, grantOf(engine, ask).status], [0, "used"]);
  // Revoked after that spend (the owner disputed it): the use stays spent.
  engine.revoke(ask.id);
  assert.equal(engine.restoreGrantUse(grantOf(engine, ask).id, web.id, again, "dirty"), false);
  assert.equal(grantOf(engine, ask).usesLeft, 0);
});

test("a standing grant's use comes back only while no other use came after it, so a ship that may have pushed is never given a second one", () => {
  const { engine, web } = setup();
  const ask = confirmInTray(engine, shipAsk(engine, web, { scope: { actionClass: SHIP_ACTION, targets: [TASK], members: [web.id], uses: 2, expiresAt: "2026-12-16T09:00:00Z" } }));
  const first = engine.useGrant(grantOf(engine, ask).id, web.id, SHIP_ACTION, TASK);
  const firstAt = { grant: first.revision, ask: engine.store.get("ask", ask.id).revision };
  engine.useGrant(grantOf(engine, ask).id, web.id, SHIP_ACTION, TASK);
  assert.equal(grantOf(engine, ask).usesLeft, 0);
  assert.equal(engine.restoreGrantUse(grantOf(engine, ask).id, web.id, firstAt, "dirty"), false);
  assert.deepEqual([grantOf(engine, ask).usesLeft, grantOf(engine, ask).status], [0, "used"]);
});

test("the guard refuses expired, wrong-target, wrong-member, held, paused and stale grants", () => {
  const { engine, web, docs, chief, clock } = setup();
  const ask = confirmInTray(engine, shipAsk(engine, web, { scope: { actionClass: SHIP_ACTION, targets: [TASK], members: [web.id], uses: 2, expiresAt: "2026-12-15T12:00:00Z" } }));
  assert.ok(guard(engine, web.id).ok);
  // Wrong target, wrong member, wrong action class.
  assert.match(JSON.stringify(guard(engine, web.id, { target: "t_9f9f9f9f" })), /no Team grant from the owner covers ship for t_9f9f9f9f/);
  assert.equal(guard(engine, docs.id).ok, false);
  assert.equal(guard(engine, chief.id).ok, false);
  assert.equal(guard(engine, web.id, { actionClass: "destroy" }).ok, false);
  // Two uses make a standing grant: each use is bound to the head the task's
  // latest approving review recorded, checked right before the push
  // (approvedHeads), not to the report time. One task and one use keep the
  // report rule (next test) and bind to the head read at the confirm.
  assert.ok(guard(engine, web.id, { reportedAt: "2026-12-15T09:30:00.000Z" }).ok);
  assert.ok(guard(engine, web.id, { reportedAt: null }).ok);
  // On hold: a grant can't be used before its notBefore.
  const grant = grantOf(engine, ask);
  engine.store.put("grant", { ...grant, notBefore: "2026-12-15T09:10:00.000Z", revision: grant.revision + 1 }, grant.revision);
  assert.match(JSON.stringify(guard(engine, web.id)), /on hold/);
  clock("2026-12-15T09:10:00Z");
  assert.ok(guard(engine, web.id).ok);
  // Expired.
  clock("2026-12-15T12:00:00Z");
  assert.match(JSON.stringify(guard(engine, web.id)), /used, expired or revoked/);
  // Pause and revoke: the member is paused and the grant revoked.
  clock("2026-12-15T10:00:00Z");
  assert.ok(guard(engine, web.id).ok);
  engine.revoke(ask.id);
  assert.match(JSON.stringify(guard(engine, web.id)), /paused/);
  engine.saveMember(engine.store.get("member", web.id), { status: "active" });
  assert.equal(guard(engine, web.id).ok, false);
});

test("the work counts as changed from its report, not from when the poll saw the turn end", () => {
  // The poll records finishedAt as the time it started, before an ask raised
  // while the turn was still committing; the report always goes out after.
  const finishedAt = "2026-12-15T08:59:00.000Z";
  assert.equal(reportedAt({ finishedAt, notifiedAt: "2026-12-15T09:00:30.000Z" }), "2026-12-15T09:00:30.000Z");
  assert.equal(reportedAt({ finishedAt, notifiedAt: null }), null, "not reported yet");
  assert.equal(reportedAt({ finishedAt, notifiedAt: "2026-12-15T08:00:00.000Z" }), null, "the report was for an earlier turn");
  assert.equal(reportedAt({ finishedAt: null, notifiedAt: null }), null, "running");
  const { engine, web } = setup();
  confirmInTray(engine, shipAsk(engine, web));
  // Asked at 09:00, after the poll's finishedAt but before the turn was reported.
  assert.match(JSON.stringify(guard(engine, web.id, { reportedAt: reportedAt({ finishedAt, notifiedAt: "2026-12-15T09:00:30.000Z" }) })), /predates the task's latest turn/);
  assert.match(JSON.stringify(guard(engine, web.id, { reportedAt: null })), /hasn't been reported/);
});

test("nothing an agent can do confirms a grant: a choice waiting for confirm, a Contained answer or a forged record", () => {
  const { engine, web } = setup();
  // A typed answer (team_answer_card's path) only reaches the confirm step.
  const ask = shipAsk(engine, web);
  const typed = engine.answer({ askId: ask.id, revision: ask.revision, option: "approve", text: "ship it", surface: "tool" }, "typed reply");
  assert.equal(typed.ask.state, "confirming");
  assert.equal(engine.store.list("grant").length, 0);
  assert.match(JSON.stringify(guard(engine, web.id)), /no Team grant/);
  // Shipping can't be scoped to a Contained answer.
  assert.throws(
    () => shipAsk(engine, web, { options: [{ id: "approve", label: "Approve", effect: "Ship", tier: "contained", recommended: false, action: "answer" }] }),
    /requires confirmation/,
  );
  // A grant record written without the owner's confirm step never counts.
  const open = shipAsk(engine, web, { title: "Ship it again" });
  const at = engine.at();
  engine.store.put("grant", {
    actionClass: SHIP_ACTION, targets: [TASK], members: [web.id], expiresAt: "2026-12-16T09:00:00.000Z", uses: 1,
    id: "g_forged", askId: open.id, status: "active", usesLeft: 1, notBefore: at, consent: null, work: null, revision: 0, createdAt: at, updatedAt: at,
  });
  assert.match(JSON.stringify(guard(engine, web.id)), /wasn't confirmed by the owner/);
});

test("a chief's ask for a lead carries the lead's grant, not the chief's or another lead's", () => {
  const { engine, web, docs, chief } = setup();
  // What team_create_ask records for the chief asking for the web lead.
  const ask = confirmInTray(engine, shipAsk(engine, web));
  assert.equal(ask.threadId, "home-web");
  assert.ok(guard(engine, web.id).ok);
  assert.equal(guard(engine, chief.id).ok, false);
  assert.equal(guard(engine, docs.id).ok, false);
  // A scope can't name a member other than the asking one.
  assert.throws(
    () => shipAsk(engine, chief, { scope: { actionClass: SHIP_ACTION, targets: [TASK], members: [web.id], uses: 1, expiresAt: "2026-12-16T09:00:00Z" } }),
    /Scope must name the asking member/,
  );
  // The owner's confirm wakes the lead with a labelled relay; the grant, not the relay, is consent.
  const relay = engine.store.list("receipt").find((r) => r.threadId === "home-web" && r.text.includes(ask.id));
  assert.ok(relay);
  assert.ok(relay.text.includes(CONSENT));
});

test("the blocked guard's hint asks for a scoped Approve ask, never a typed line", () => {
  const { web } = setup();
  const hint = scopedAskHint(web, { id: TASK });
  assert.match(hint, /team_create_ask with verb "Approve"/);
  assert.match(hint, new RegExp(`targets: \\["${TASK}"\\], members: \\["${web.id}"\\]`));
  assert.match(hint, /actionClass: "ship"/);
  assert.match(hint, /Don't ask the owner to type or paste an approval/);
  assert.ok(hint.includes(CONSENT));
});
