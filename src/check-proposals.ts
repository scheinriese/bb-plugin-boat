// A project's own checks (src/auto-checks.ts) change only when the owner
// approves a proposal (docs/team/SPEC.md §5.12). Anyone may propose checks for
// a project, an agent with bb's CLI included (`bb boat project set <id>
// --check name=command`): the proposal waits, with its exact commands, in
// Your move and the tray (Team), in a message in the chief's chat, and in a
// push notice. It applies only with the owner's consent to exactly that
// proposal, its id and the hash of its project and commands: a tap (a UI
// handler's consent, src/owner-consent.ts), which applies after a 30-second
// hold with Cancel and an always-sent notice (any bb client can call a UI
// handler, an agent with bb's CLI included, as for a Team grant's ship), or
// their own words in the chief's chat, "Approve checks for <project>"
// (team_owner_approve, through the final gate), which apply at once. A new
// proposal for the project replaces it, so an approval of the old one never
// applies the new one. This is the only code that hands a project's checks to
// ProjectStore.save: no agent applies them, and no import does.
import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { CheckProposalView } from "../contract-auto.ts";
import { sameChecks, type OwnerConsent } from "../contract-consent.ts";
import { assertOwnerConsent } from "./owner-consent.ts";
import { projectChecksSchema, projectInput, type BoatProject, type ProjectCheck, type ProjectStore } from "./projects.ts";
import { TaskError } from "./service.ts";

let holdMs = 30_000;
/** The hold before a tapped approval applies (30 s), shortened for tests. */
export function setChecksHoldForTests(ms: number): void {
  holdMs = ms;
}
export const checksHoldMs = () => holdMs;

/** One project's checks as proposed, waiting for the owner. */
export interface CheckProposal {
  id: string;
  projectId: string;
  /** The checks it sets, in order; none: back to the approved commit's package.json scripts. */
  checks: ProjectCheck[];
  /** sha256 of the project's id and these checks: what an approval names. */
  hash: string;
  /** The chat a CLI call came from, as bb forwarded it (null: none). */
  fromThreadId: string | null;
  /** When it was proposed: the owner's words cover it only if written after. */
  at: string;
}

/** What an approval of a proposal names: its project and its checks, names and commands in order. */
export function proposalHash(projectId: string, checks: readonly ProjectCheck[]): string {
  return createHash("sha256").update(JSON.stringify([projectId, checks.map(({ name, command }) => [name, command])])).digest("hex");
}

/** Checks as plain lines, `name: command`, exactly as they'd run. */
export function checkLines(checks: readonly ProjectCheck[]): string[] {
  return checks.map(({ name, command }) => `${name}: ${command}`);
}

/** A fenced block for text that may hold backticks: longer than any run of them inside. */
export function fenced(lines: readonly string[]): string {
  const text = lines.join("\n");
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

/**
 * The proposals waiting, as the tray and Your move show them: each with its
 * project's name, its exact commands, and the checks it would replace.
 */
export function checkProposalViews(runtime: { checkProposals?: CheckProposals; projects?: ProjectStore }): CheckProposalView[] {
  return (runtime.checkProposals?.list() ?? []).flatMap((proposal) => {
    const project = runtime.projects?.get(proposal.projectId) ?? null;
    if (project === null) return [];
    const plain = (checks: readonly ProjectCheck[]) => checks.map(({ name, command }) => ({ name, command }));
    return [{ id: proposal.id, projectId: project.id, projectName: project.name, checks: plain(proposal.checks), current: plain(project.checks ?? []), hash: proposal.hash, at: proposal.at, heldUntil: runtime.checkProposals!.heldUntil(proposal.id) }];
  });
}

export interface CheckProposalDeps {
  db: () => Database.Database;
  projects: ProjectStore;
  /** A push notice on the owner's devices, always sent. */
  notify(notice: { title: string; body: string }): Promise<void>;
  /**
   * Post into the chief's current home chat, as the plugin (never the owner's
   * words). Resolves to the chief's name when Team is on and it was sent;
   * null when there's no chief to tell.
   */
  tellChief(text: string): Promise<string | null>;
  changed(): void;
  warn(message: string): void;
}

const PREFIX = "checks-proposal:";

/** Checks for a notice, each with its command, kept short. */
function short(checks: readonly ProjectCheck[]): string {
  const text = checks.length ? checks.map(({ name, command }) => `${name} (${command.length > 60 ? `${command.slice(0, 59)}…` : command})`).join(", ") : "back to package.json's scripts";
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}
type Row = Record<string, unknown>;

export class CheckProposals {
  private readonly deps: CheckProposalDeps;
  /** Tapped approvals in their hold: in memory only, so a restart drops them (the proposal stays waiting). */
  private readonly held = new Map<string, { until: string; timer: ReturnType<typeof setTimeout> }>();

  constructor(deps: CheckProposalDeps) {
    this.deps = deps;
  }

  /**
   * Every proposal waiting, oldest first. One for a project that's gone, or
   * that was added again since (a new project), no longer counts.
   */
  list(): CheckProposal[] {
    const rows = this.deps.db().prepare(`SELECT value FROM auto_ship_state WHERE key LIKE ? ORDER BY rowid`).all(`${PREFIX}%`) as Row[];
    const proposals: CheckProposal[] = [];
    for (const row of rows) {
      let proposal: CheckProposal;
      try {
        proposal = JSON.parse(String(row.value)) as CheckProposal;
      } catch {
        continue;
      }
      const project = this.deps.projects.get(proposal.projectId);
      const checks = projectChecksSchema.safeParse(proposal.checks);
      if (!project || !checks.success || Date.parse(proposal.at) < Date.parse(project.createdAt)) continue;
      if (proposal.hash !== proposalHash(proposal.projectId, checks.data)) continue;
      proposals.push({ ...proposal, checks: checks.data });
    }
    return proposals.sort((a, b) => a.at.localeCompare(b.at));
  }

  /** The proposal waiting for this project, if any. */
  pending(projectId: string): CheckProposal | null {
    return this.list().find((proposal) => proposal.projectId === projectId) ?? null;
  }

  /**
   * Propose these checks for the project ([]: back to package.json's).
   * Anyone may; it replaces one waiting, and the owner hears of it with the
   * exact commands. Nothing changes until they approve it.
   */
  async propose(projectId: string, checks: readonly ProjectCheck[], fromThreadId: string | null): Promise<CheckProposal> {
    const project = this.deps.projects.get(projectId);
    if (project === null) throw new TaskError(`There is no project ${projectId}.`, "not_found");
    const parsed = projectChecksSchema.parse(checks);
    if (sameChecks(parsed, project.checks)) throw new TaskError(`Those are already ${project.name}'s checks: nothing to propose.`, "invalid_value");
    // It replaces the one waiting: a tap in its hold goes with it.
    const replaced = this.pending(projectId);
    if (replaced) this.cancel(replaced.id);
    const proposal: CheckProposal = {
      id: `cp_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      projectId,
      checks: parsed,
      hash: proposalHash(projectId, parsed),
      fromThreadId,
      at: new Date().toISOString(),
    };
    this.deps
      .db()
      .prepare(`INSERT INTO auto_ship_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(`${PREFIX}${projectId}`, JSON.stringify(proposal));
    this.deps.changed();
    await this.announce(project, proposal);
    return proposal;
  }

  /** Withdraw a proposal (anyone: nothing changes). Returns it, or null if it's not waiting. */
  decline(proposalId: string): CheckProposal | null {
    const proposal = this.list().find((entry) => entry.id === proposalId) ?? null;
    if (proposal === null) return null;
    this.cancel(proposalId);
    this.deps.db().prepare(`DELETE FROM auto_ship_state WHERE key = ?`).run(`${PREFIX}${proposal.projectId}`);
    this.deps.changed();
    return proposal;
  }

  /** When a tapped approval of this proposal applies, while it's in its hold; else null. */
  heldUntil(proposalId: string): string | null {
    return this.held.get(proposalId)?.until ?? null;
  }

  /**
   * The owner's tap on exactly this proposal: checked now, and applied after
   * the 30-second hold unless it's cancelled, replaced or withdrawn first. A
   * tap reaches a UI handler, which any bb client can call (an agent with
   * bb's CLI included), so the owner's devices hear of it at once, always,
   * with Cancel in the tray: as for a Team grant's ship.
   */
  hold(proposalId: string, hash: string, consent: OwnerConsent): { until: string } {
    const proposal = this.list().find((entry) => entry.id === proposalId) ?? null;
    if (proposal === null || proposal.hash !== hash)
      throw new TaskError("Not approved: those checks were changed or withdrawn since they were shown. Review the ones waiting now.", "approval_stale");
    assertOwnerConsent(consent, { kind: "checks", projectId: proposal.projectId, proposalId, hash });
    const already = this.held.get(proposalId);
    if (already) return { until: already.until };
    const until = new Date(Date.now() + holdMs).toISOString();
    const timer = setTimeout(() => {
      this.held.delete(proposalId);
      try {
        // Still exactly the one waiting, or nothing: approve checks it again.
        this.approve(proposalId, hash, consent);
      } catch (error) {
        this.deps.warn(`checks approval: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, holdMs);
    (timer as { unref?: () => void }).unref?.();
    this.held.set(proposalId, { until, timer });
    this.deps.changed();
    const project = this.deps.projects.get(proposal.projectId);
    void this.deps
      .notify({
        title: `Checks for ${project?.name ?? proposal.projectId} apply in ${Math.round(holdMs / 1000)} s`,
        body: `${short(proposal.checks)}. If that wasn't you, Cancel it in the tray.`,
      })
      .catch((error: unknown) => this.deps.warn(`checks notice: ${error instanceof Error ? error.message : String(error)}`));
    return { until };
  }

  /** Cancel a tapped approval in its hold (anyone: it's stricter). The proposal stays waiting. */
  cancel(proposalId: string): boolean {
    const entry = this.held.get(proposalId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.held.delete(proposalId);
    this.deps.changed();
    return true;
  }

  /**
   * Apply exactly this proposal: only with the owner's consent to it, minted
   * by a UI handler or from their words in the chief's chat for its project,
   * id and hash, while it's still the one waiting. Synchronous: callers check
   * their final gate right before it, with nothing awaited between.
   */
  approve(proposalId: string, hash: string, consent: OwnerConsent): BoatProject {
    const proposal = this.list().find((entry) => entry.id === proposalId) ?? null;
    if (proposal === null || proposal.hash !== hash)
      throw new TaskError("Not approved: those checks were changed or withdrawn since they were shown. Review the ones waiting now.", "approval_stale");
    assertOwnerConsent(consent, { kind: "checks", projectId: proposal.projectId, proposalId, hash });
    const project = this.deps.projects.get(proposal.projectId);
    if (project === null) throw new TaskError(`Not approved: there is no project ${proposal.projectId}.`, "not_found");
    // Applied now: a tap's hold on it has nothing left to do.
    const entry = this.held.get(proposalId);
    if (entry) {
      clearTimeout(entry.timer);
      this.held.delete(proposalId);
    }
    this.deps.db().prepare(`DELETE FROM auto_ship_state WHERE key = ?`).run(`${PREFIX}${proposal.projectId}`);
    const saved = this.deps.projects.save(projectInput(project), { checks: proposal.checks });
    this.deps.changed();
    return saved;
  }

  /** The owner hears of a proposal: a push notice, and (Team on) a message in the chief's chat with the exact commands. */
  private async announce(project: BoatProject, proposal: CheckProposal): Promise<void> {
    const what = proposal.checks.length ? fenced(checkLines(proposal.checks)) : "None of its own: the approved commit's package.json scripts (test, typecheck, build), as before.";
    const now = project.checks?.length ? `Its checks now:\n${fenced(checkLines(project.checks))}` : "Its checks now: the approved commit's package.json scripts.";
    const chief = await this.deps
      .tellChief(
        `[boat] Checks proposed for ${project.name} (${project.id}), waiting for the owner's approval:\n${what}\n${now}\nOnly the owner applies them: a tap in the tray, or their own message here, "Approve checks for ${project.name}" (team_owner_approve with action checks). Never approve them for them.`,
      )
      .catch((error: unknown) => {
        this.deps.warn(`checks proposal: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
    void this.deps
      .notify({
        title: `Checks proposed for ${project.name}`,
        body: `${short(proposal.checks)}. Nothing changes until you approve them${chief ? `: in the tray, or tell ${chief} "Approve checks for ${project.name}"` : " in Your move (Team)"}.`,
      })
      .catch((error: unknown) => this.deps.warn(`checks notice: ${error instanceof Error ? error.message : String(error)}`));
  }
}
