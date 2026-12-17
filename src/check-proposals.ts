// A project's own checks (src/auto-checks.ts) change only when the owner
// approves a proposal in their own words in the chief's chat (docs/team/SPEC.md
// §5.12, §5.13). Anyone may propose checks for a project, an agent with bb's
// CLI included (`bb boat project set <id> --check name=command`, or
// `name@owner/repo=command` for another of its repos). Each check in a
// proposal names the repo it runs in (the project's first repo unless it
// says another). A proposal is named by an id from the hash of its project
// and exact commands and repos (`c_3f9a2b`), and each id names one content,
// ever: a different content whose
// short id was already shown gets a longer one, so an edit or a replacement
// always has an id the owner hasn't seen. It waits, with that id and its exact
// commands, in Your move and the tray (to read, nothing to tap), in a message
// in the chief's chat and in a push notice, and applies only when the owner's
// own message there names that id ("Approve checks c_3f9a2b",
// team_owner_approve, with the id still the waiting proposal's at the final
// gate). There's no tap for it: bb can't tell its app from a client using its
// CLI. This is the only code that hands a project's checks to
// ProjectStore.save: no agent applies them, and no import does.
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { CheckProposalView } from "../contract-auto.ts";
import { checkEntry, sameChecks, type OwnerConsent } from "../contract-consent.ts";
import { checkLabel } from "./auto-checks.ts";
import { assertOwnerConsent } from "./owner-consent.ts";
import { checksInRepos, projectChecksSchema, projectInput, type BoatProject, type ProjectCheck, type ProjectStore } from "./projects.ts";
import { TaskError } from "./service.ts";

/** A proposal's id as the owner says it: `c_` and hex digits (6, or more when a shorter one was taken). */
export const PROPOSAL_ID = /^c_[0-9a-f]{1,64}$/;

let idDigits = 6;
/** How many hex digits a proposal's id starts with (6); fewer in tests, to make ids collide. */
export function setProposalIdDigitsForTests(digits: number): void {
  idDigits = digits;
}

/** One project's checks as proposed, waiting for the owner. */
export interface CheckProposal {
  /** `c_` and the start of `hash`: what the owner's words name. It names this content and no other, ever. */
  id: string;
  projectId: string;
  /** The checks it sets, in order, each with the repo it runs in; none: back to the approved commit's package.json scripts. */
  checks: ProjectCheck[];
  /** sha256 of the project's id and these checks (names, commands and repos). */
  hash: string;
  /** The chat a CLI call came from, as bb forwarded it (null: none). */
  fromThreadId: string | null;
  /** When it was proposed: the owner's words cover it only if written after. */
  at: string;
}

/** What a proposal's id comes from: its project and its checks, names, commands and repos in order (checkEntry). */
export function proposalHash(projectId: string, checks: readonly ProjectCheck[]): string {
  return createHash("sha256").update(JSON.stringify([projectId, checks.map(checkEntry)])).digest("hex");
}

/** Checks as plain lines, `name in owner/repo: command`, exactly as they'd run. */
export function checkLines(checks: readonly ProjectCheck[]): string[] {
  return checks.map((check) => `${checkLabel(check)}: ${check.command}`);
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
 * id, its project's name, its exact commands, and the checks it would replace.
 */
export function checkProposalViews(runtime: { checkProposals?: CheckProposals; projects?: ProjectStore }): CheckProposalView[] {
  return (runtime.checkProposals?.list() ?? []).flatMap((proposal) => {
    const project = runtime.projects?.get(proposal.projectId) ?? null;
    if (project === null) return [];
    const plain = (checks: readonly ProjectCheck[]) => checks.map(({ name, command, repo }) => ({ name, command, ...(repo !== undefined ? { repo } : {}) }));
    return [{ id: proposal.id, projectId: project.id, projectName: project.name, checks: plain(proposal.checks), current: plain(project.checks ?? []), hash: proposal.hash, at: proposal.at }];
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

/** The proposal waiting for a project. */
const PREFIX = "checks-proposal:";
/** Every id ever shown, with the one hash it names. */
const ID_PREFIX = "checks-proposal-id:";

/** Checks for a notice, each with its command, kept short. */
function short(checks: readonly ProjectCheck[]): string {
  const text = checks.length ? checks.map((check) => `${checkLabel(check)} (${check.command.length > 60 ? `${check.command.slice(0, 59)}…` : check.command})`).join(", ") : "back to package.json's scripts";
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}
type Row = Record<string, unknown>;

export class CheckProposals {
  private readonly deps: CheckProposalDeps;

  constructor(deps: CheckProposalDeps) {
    this.deps = deps;
  }

  /**
   * Every proposal waiting, oldest first. One whose id doesn't name its
   * content, or for a project that's gone or was added again since (a new
   * project), doesn't count.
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
      if (proposal.hash !== proposalHash(proposal.projectId, checks.data) || this.named(proposal.id) !== proposal.hash) continue;
      proposals.push({ ...proposal, checks: checks.data });
    }
    return proposals.sort((a, b) => a.at.localeCompare(b.at));
  }

  /** The proposal waiting for this project, if any. */
  pending(projectId: string): CheckProposal | null {
    return this.list().find((proposal) => proposal.projectId === projectId) ?? null;
  }

  /** The proposal waiting with this id, if any (ids are any case as said). */
  get(id: string): CheckProposal | null {
    const wanted = id.trim().toLowerCase();
    return this.list().find((proposal) => proposal.id === wanted) ?? null;
  }

  /**
   * Propose these checks for the project ([]: back to package.json's), each
   * in the repo it names or else the project's first (checksInRepos), so the
   * proposal and its id always say where each one runs. Anyone may; it
   * replaces one waiting, and the owner hears of it with its id and the
   * exact commands and repos. Nothing changes until their words name it.
   */
  async propose(projectId: string, checks: readonly ProjectCheck[], fromThreadId: string | null): Promise<CheckProposal> {
    const project = this.deps.projects.get(projectId);
    if (project === null) throw new TaskError(`There is no project ${projectId}.`, "not_found");
    const valid = projectChecksSchema.parse(checks);
    let parsed: ProjectCheck[];
    try {
      parsed = checksInRepos(project, valid);
    } catch (error) {
      throw new TaskError(error instanceof Error ? error.message : String(error), "invalid_value");
    }
    if (sameChecks(parsed, project.checks)) throw new TaskError(`Those are already ${project.name}'s checks: nothing to propose.`, "invalid_value");
    const hash = proposalHash(projectId, parsed);
    const proposal: CheckProposal = { id: this.claim(hash), projectId, checks: parsed, hash, fromThreadId, at: new Date().toISOString() };
    this.deps
      .db()
      .prepare(`INSERT INTO auto_ship_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(`${PREFIX}${projectId}`, JSON.stringify(proposal));
    this.deps.changed();
    await this.announce(project, proposal);
    return proposal;
  }

  /** Withdraw the proposal waiting for a project (anyone: nothing changes). Returns it, or null if none was. */
  withdraw(projectId: string): CheckProposal | null {
    const proposal = this.pending(projectId);
    if (proposal === null) return null;
    this.deps.db().prepare(`DELETE FROM auto_ship_state WHERE key = ?`).run(`${PREFIX}${projectId}`);
    this.deps.changed();
    return proposal;
  }

  /**
   * Apply exactly this proposal: only with the owner's consent from their own
   * words in the chief's chat (src/team/chief-consent.ts mints it after the
   * final gate) for its project, id and hash, while it's the one waiting with
   * that id. Synchronous: the caller checks its gate right before, with
   * nothing awaited between.
   */
  approve(id: string, hash: string, consent: OwnerConsent): BoatProject {
    if (consent?.channel !== "chief-chat") throw new TaskError("Not approved: only the owner's own words in the chief's chat apply a project's checks.", "approval_required");
    const proposal = this.get(id);
    if (proposal === null || proposal.hash !== hash)
      throw new TaskError(`Not approved: no proposal ${id} is waiting (it was applied, withdrawn, or replaced by one with another id).`, "approval_stale");
    assertOwnerConsent(consent, { kind: "checks", projectId: proposal.projectId, proposalId: proposal.id, hash });
    const project = this.deps.projects.get(proposal.projectId);
    if (project === null) throw new TaskError(`Not approved: there is no project ${proposal.projectId}.`, "not_found");
    this.deps.db().prepare(`DELETE FROM auto_ship_state WHERE key = ?`).run(`${PREFIX}${proposal.projectId}`);
    const saved = this.deps.projects.save(projectInput(project), { checks: proposal.checks });
    this.deps.changed();
    return saved;
  }

  /** The hash an id was given for, if it ever was. */
  private named(id: string): string | null {
    const row = this.deps.db().prepare(`SELECT value FROM auto_ship_state WHERE key = ?`).get(`${ID_PREFIX}${id}`) as Row | undefined;
    return row === undefined ? null : String(row.value);
  }

  /**
   * The id for this content: its hash's first hex digits, as few as names no
   * other content (6 when they're free), kept for good. The same content keeps
   * its id; another one never gets an id that was shown for something else.
   */
  private claim(hash: string): string {
    for (let digits = Math.max(1, idDigits); ; digits = Math.min(hash.length, digits + 2)) {
      const id = `c_${hash.slice(0, digits)}`;
      const owner = this.named(id);
      if (owner === hash) return id;
      if (owner === null) {
        this.deps.db().prepare(`INSERT INTO auto_ship_state (key, value) VALUES (?, ?)`).run(`${ID_PREFIX}${id}`, hash);
        return id;
      }
      if (digits === hash.length) throw new Error("This proposal's id is taken");
    }
  }

  /** The owner hears of a proposal: a push notice, and (Team on) a message in the chief's chat with its id and exact commands. */
  private async announce(project: BoatProject, proposal: CheckProposal): Promise<void> {
    const what = proposal.checks.length ? fenced(checkLines(proposal.checks)) : "None of its own: the approved commit's package.json scripts (test, typecheck, build), as before.";
    const now = project.checks?.length ? `Its checks now:\n${fenced(checkLines(project.checks))}` : "Its checks now: the approved commit's package.json scripts.";
    const chief = await this.deps
      .tellChief(
        `[boat] Checks proposed for ${project.name} (${project.id}), waiting for the owner's approval: proposal ${proposal.id}.\n${what}\n${now}\nOnly the owner applies them, with their own message here naming this proposal: "Approve checks ${proposal.id}" (team_owner_approve with action checks and targets ["${proposal.id}"]). A project name alone never approves checks, and a proposal changed since has another id. Show them the commands; never approve them for them.`,
      )
      .catch((error: unknown) => {
        this.deps.warn(`checks proposal: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
    void this.deps
      .notify({
        title: `Checks proposed for ${project.name} (${proposal.id})`,
        body: `${short(proposal.checks)}. Nothing changes until you ${chief ? `tell ${chief} "Approve checks ${proposal.id}"` : `say "Approve checks ${proposal.id}" in the chief's chat (Team)`}.`,
      })
      .catch((error: unknown) => this.deps.warn(`checks notice: ${error instanceof Error ? error.message : String(error)}`));
  }
}
