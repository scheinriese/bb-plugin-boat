// Projects: what an orchestrator works on. GitHub is the source of truth —
// sandboxes can't see local files, so every repo is cloned from GitHub.
import type Database from "better-sqlite3";
import { z } from "zod";
import { assertBranch, invalidBranchNames, normalizeRepo, parseBranchList } from "./providers/boat/api.ts";
import { DEFAULT_PROTECTED_BRANCHES } from "./sandbox-repos.ts";
import { DEFAULT_PROVIDER_ID, MACHINE_TYPES, type MachineType } from "./providers/types.ts";
import { autoPolicySchema, covers, inScope, sameChecks, type AutoPolicy } from "../contract-consent.ts";
import { CHECK_NAME, CHECK_REPO, DEFAULT_DEPENDENCY_INSTALL, DEPENDENCY_INSTALL_MODES, MAX_CHECK_COMMAND, MAX_PROJECT_CHECKS, type DependencyInstall, type ProjectCheck } from "./auto-checks.ts";

/** Longest project instructions (they go into every brief of the project's tasks). */
export const MAX_PROJECT_INSTRUCTIONS = 10_000;

export const projectRepoSchema = z.object({
  repo: z.string().trim().min(3),
  baseBranch: z.string().trim().min(1),
});

export const projectInputSchema = z.object({
  localBbProjectId: z.string().trim().min(1).max(200).nullable().optional(),
  /** Stable id (slug); generated from the name when empty. */
  id: z.string().trim().max(64).optional(),
  name: z.string().trim().min(1).max(80),
  repos: z.array(projectRepoSchema).min(1).max(8),
  environment: z.string().trim().max(80).nullable().optional(),
  snapshot: z.string().trim().max(120).nullable().optional(),
  protocolPath: z.string().trim().max(300).nullable().optional(),
  /** chat: workers are bb chats (a trusted repo); boat: boat conversations with no access to your bb. */
  workerMode: z.enum(["chat", "boat"]).optional(),
  /** pr: workers open draft pull requests; push: they only commit, and the plugin ships to the base branch once you approve. */
  delivery: z.enum(["pr", "push"]).optional(),
  /** Branches no task may push to, on top of the base branches: a list, or "release, develop". */
  protectedBranches: z.union([z.array(z.string().max(200)).max(50), z.string().max(2000)]).optional(),
  /** Added to the brief of every task of this project. */
  instructions: z.string().max(MAX_PROJECT_INSTRUCTIONS).optional(),
  /** Size of its new task sandboxes; null: the Default sandbox size setting; absent: unchanged. */
  machineType: z.enum(MACHINE_TYPES).nullable().optional(),
  /** null: configured reviewer; none: no automatic review. */
  reviewer: z.enum(["codex", "claude", "none"]).nullable().optional(),
  /** Chats of this project never continue on paid Claude after a usage limit; absent: unchanged. */
  neverPaidClaude: z.boolean().optional(),
  /** The sandbox provider for its new work (Settings › Runs on); null: the default; absent: unchanged. */
  sandboxSystem: z.enum(["linux", "macos"]).optional(),
  sandboxProvider: z.string().trim().min(1).max(40).regex(/^[a-z0-9-]+$/, "Use a sandbox provider's id, like boat.").nullable().optional(),
  /** Each repo's frozen dependency install before the plugin tests a ship (frozen, always, off); absent: unchanged. */
  dependencyInstall: z.enum(DEPENDENCY_INSTALL_MODES).optional(),
});
export type ProjectInput = z.infer<typeof projectInputSchema>;

/**
 * A project's own checks (src/auto-checks.ts), in order: the plugin runs them
 * in the checkout of the repo each names, instead of the approved commit's
 * package.json scripts there, before a ship it checks itself. Only the owner
 * applies them (a proposal they approve, src/check-proposals.ts): no project
 * input carries them, so saveProject, agent tools and the settings form
 * can't. A check without a repo (approved before checks named theirs) runs
 * in every repo; a proposal always names one (checksInRepos).
 */
export const projectChecksSchema = z
  .array(
    z.object({
      name: z.string().trim().regex(CHECK_NAME, "Name each check with letters, digits, dots, dashes or underscores, like unit or e2e."),
      command: z
        .string()
        .trim()
        .min(1, "Give each check a command.")
        .max(MAX_CHECK_COMMAND, `A check's command has at most ${MAX_CHECK_COMMAND} characters.`)
        .refine((command) => !/[\r\n\0]/.test(command), "A check's command is one line."),
      repo: z.string().trim().toLowerCase().regex(CHECK_REPO, "Name a check's repo as owner/name, like acme/web.").optional(),
    }),
  )
  .max(MAX_PROJECT_CHECKS, `A project has at most ${MAX_PROJECT_CHECKS} checks.`)
  .refine((checks) => new Set(checks.map(({ name }) => name)).size === checks.length, "Each check needs its own name.");
export type { ProjectCheck };

/**
 * Checks as a proposal for this project holds them: each in the repo it
 * names, which must be one of the project's, or else in its first repo (the
 * main one), never every repo. Throws naming the repos it may use.
 */
export function checksInRepos(project: Pick<BoatProject, "name" | "repos">, checks: readonly ProjectCheck[]): ProjectCheck[] {
  if (checks.length === 0) return [];
  const first = project.repos[0]?.repo.toLowerCase();
  if (first === undefined) throw new Error(`${project.name} has no repo to run checks in.`);
  return checks.map((check) => {
    const repo = (check.repo ?? first).toLowerCase();
    if (!project.repos.some((entry) => entry.repo.toLowerCase() === repo))
      throw new Error(`${check.repo} isn't one of ${project.name}'s repos (${project.repos.map((entry) => entry.repo).join(", ")}).`);
    return { name: check.name, command: check.command, repo };
  });
}

export interface ProjectRepo {
  /** owner/name */
  repo: string;
  baseBranch: string;
}

export interface BoatProject {
  localBbProjectId?: string | null;
  id: string;
  name: string;
  /** The first repo is the main one: branches, PRs and the protocol file live there. */
  repos: ProjectRepo[];
  /** boat environment for workers (`boat new --environment`); null = your default. */
  environment: string | null;
  /** Saved boat snapshot to start workers from (`boat new --from`). */
  snapshot: string | null;
  /** Repo-specific orchestrator rules, a path inside the main repo. */
  protocolPath: string | null;
  /** How workers run for this project's repos (chat = trusted: bb chats). */
  workerMode: "chat" | "boat";
  /**
   * How work lands: draft PRs (pr), pushed to the base branch once you
   * approve a preview (push), or automatically after an independent review
   * (auto: only with the owner's autoShip policy; its tasks land the
   * policy's way, see landing()).
   */
  delivery: "pr" | "push" | "auto";
  /** The owner's standing auto-ship policy (delivery auto); set only by setAutoPolicy. */
  autoShip?: AutoPolicy | null;
  /** Branches no task may push to, on top of the base branches (and main, master and the extra ones from the settings). */
  protectedBranches: string[];
  /** Added to the brief of every task of this project ("" for none). */
  instructions: string;
  /** Size of new task sandboxes for this project (and their reviews); null: the Default sandbox size setting. */
  machineType: MachineType | null;
  reviewer?: "codex" | "claude" | "none" | null;
  /** Its chats stopped at a usage limit wait for included usage instead of continuing on paid Claude (src/paid-resume.ts). */
  neverPaidClaude?: boolean;
  /**
   * The sandbox provider its new work runs on (Settings › Runs on; the
   * registry's forProject reads it). Absent: the default provider, boat.dev.
   */
  sandboxProvider?: string;
  sandboxSystem?: "linux" | "macos";
  /**
   * The owner's own checks for the ship checks the plugin runs itself
   * (projectChecksSchema); absent: the approved commit's package.json scripts.
   */
  checks?: ProjectCheck[];
  /** When its checks last changed: the owner's OK in the chief's chat covers them only if they wrote after it. */
  checksAt?: string;
  /**
   * Before the ship checks the plugin runs, each repo's frozen dependency
   * install (src/auto-checks.ts): before every run (always), only when what
   * it reads changed since the sandbox's last one, as far as the plugin can
   * tell (frozen, faster, with known limits), or never (off).
   * Absent: always.
   */
  dependencyInstall?: DependencyInstall;
  createdAt: string;
  updatedAt: string;
}

export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "project"
  );
}

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

/**
 * Validate and normalize user input; throws with a readable message.
 * `checks`: the project's own checks, only from the owner's paths (undefined
 * keeps them; [] goes back to package.json's).
 */
export function normalizeProject(input: ProjectInput, existing?: BoatProject | null, checks?: readonly ProjectCheck[]): BoatProject {
  const parsed = projectInputSchema.parse(input);
  const repos = parsed.repos.map((entry) => ({
    repo: normalizeRepo(entry.repo),
    baseBranch: assertBranch(entry.baseBranch, "base branch"),
  }));
  const seen = new Set<string>();
  for (const entry of repos) {
    if (seen.has(entry.repo.toLowerCase())) throw new Error(`${entry.repo} is listed twice.`);
    seen.add(entry.repo.toLowerCase());
  }
  const protocolPath = clean(parsed.protocolPath);
  if (protocolPath !== null && (protocolPath.startsWith("/") || protocolPath.split("/").includes(".."))) {
    throw new Error("The protocol file must be a relative path inside the main repo, like docs/agents/orchestrator.md.");
  }
  const environment = clean(parsed.environment);
  if (environment !== null && !/^[A-Za-z0-9._-]+$/.test(environment)) {
    throw new Error(`"${environment}" is not a boat environment name.`);
  }
  let protectedList = existing?.protectedBranches ?? [];
  if (parsed.protectedBranches !== undefined) {
    const text = Array.isArray(parsed.protectedBranches) ? parsed.protectedBranches.join(",") : parsed.protectedBranches;
    const invalid = invalidBranchNames(text);
    if (invalid.length > 0) {
      throw new Error(`${invalid.map((name) => `"${name}"`).join(", ")} ${invalid.length === 1 ? "isn't a branch name" : "aren't branch names"}. Use branch names separated by commas, like release, develop.`);
    }
    protectedList = parseBranchList(text);
  }
  const now = new Date().toISOString();
  const ownChecks: ProjectCheck[] = checks !== undefined ? projectChecksSchema.parse(checks) : (existing?.checks ?? []);
  const checksChanged = !sameChecks(ownChecks, existing?.checks);
  return {
    localBbProjectId: parsed.localBbProjectId !== undefined ? parsed.localBbProjectId : (existing?.localBbProjectId ?? null),
    id: existing?.id ?? (clean(parsed.id) ? slugify(parsed.id!) : slugify(parsed.name)),
    name: parsed.name,
    repos,
    environment,
    snapshot: clean(parsed.snapshot),
    protocolPath,
    workerMode: parsed.workerMode ?? existing?.workerMode ?? "chat",
    // saveProject can't turn auto on (its input has no "auto"); naming pr or
    // push turns it off, and so does changing the repos, base branches or
    // checks it was approved for. Leaving delivery out and those alone keeps it.
    ...(parsed.delivery !== undefined || existing?.delivery !== "auto" || !existing.autoShip || !covers(existing.autoShip, { repos, checks: ownChecks })
      ? { delivery: parsed.delivery ?? (existing?.delivery === "auto" ? (existing.autoShip?.landing ?? "push") : existing?.delivery) ?? "pr" }
      : { delivery: "auto" as const, autoShip: existing.autoShip }),
    protectedBranches: protectedList,
    instructions: parsed.instructions !== undefined ? parsed.instructions.trim() : (existing?.instructions ?? ""),
    machineType: parsed.machineType !== undefined ? parsed.machineType : (existing?.machineType ?? null),
    reviewer: parsed.reviewer !== undefined ? parsed.reviewer : (existing?.reviewer ?? null),
    // Kept only when on, so older projects and their backups stay as they were.
    ...((parsed.neverPaidClaude ?? existing?.neverPaidClaude) === true ? { neverPaidClaude: true } : {}),
    // Likewise only when the project picked a provider of its own.
    ...((parsed.sandboxSystem ?? existing?.sandboxSystem) === "macos" ? { sandboxSystem: "macos" as const } : {}),
    ...providerPick(parsed.sandboxProvider !== undefined ? parsed.sandboxProvider : existing?.sandboxProvider),
    // Kept only when it has some, so older projects and their backups stay as they were.
    ...(ownChecks.length > 0 ? { checks: ownChecks } : {}),
    ...(checksChanged ? { checksAt: now } : existing?.checksAt ? { checksAt: existing.checksAt } : {}),
    // Kept only when it isn't the default (always), so older projects and their backups stay as they were.
    ...installPick(parsed.dependencyInstall ?? existing?.dependencyInstall),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

export { DEFAULT_PROTECTED_BRANCHES };

/** Branches protected in every sandbox: main, master and the "Extra protected branches" setting. */
export function alwaysProtectedBranches(extra: readonly string[] = []): string[] {
  return [...new Set([...DEFAULT_PROTECTED_BRANCHES, ...extra])];
}

/**
 * Branches that must never receive a task's push for this project: the
 * always-protected ones (`always`), its base branches, its own protected
 * branches and `extra`.
 */
export function protectedBranches(
  project: (Pick<BoatProject, "repos"> & { protectedBranches?: readonly string[] }) | null,
  extra: (string | null)[] = [],
  always: readonly string[] = DEFAULT_PROTECTED_BRANCHES,
): string[] {
  const set = new Set<string>(always);
  for (const entry of project?.repos ?? []) set.add(entry.baseBranch);
  for (const branch of project?.protectedBranches ?? []) set.add(branch);
  for (const branch of extra) if (branch) set.add(branch);
  return [...set];
}

/** A project's own provider, kept only when it names one (not the default's id: that's no pick). */
function providerPick(value: unknown): { sandboxProvider?: string } {
  return typeof value === "string" && /^[a-z0-9-]{1,40}$/.test(value) && value !== DEFAULT_PROVIDER_ID ? { sandboxProvider: value } : {};
}

/** A project's dependency install, kept only when it isn't the default (always). */
function installPick(value: unknown): { dependencyInstall?: DependencyInstall } {
  return (value === "frozen" || value === "off") && value !== DEFAULT_DEPENDENCY_INSTALL ? { dependencyInstall: value } : {};
}

type Row = Record<string, unknown>;

/**
 * auto only with a well-formed policy of this project's own (anything else
 * falls back to the stricter push); pr and push carry no policy.
 */
function storedDelivery(project: Pick<BoatProject, "id" | "delivery" | "autoShip" | "repos" | "checks">): Pick<BoatProject, "delivery" | "autoShip"> {
  if (project.delivery === "auto") {
    const policy = autoPolicySchema.safeParse(project.autoShip);
    if (policy.success && policy.data.projectId === project.id && covers(policy.data, project)) return { delivery: "auto", autoShip: policy.data };
    // A policy that isn't well-formed, isn't this project's, or no longer
    // covers its repos or checks: back to how its tasks landed, never wider.
    return { delivery: policy.success ? policy.data.landing : "push" };
  }
  return { delivery: project.delivery === "push" ? "push" : "pr" };
}

/** How this project's tasks land: auto lands its policy's way (pull requests merged, or commits shipped). */
export function landing(project: Pick<BoatProject, "delivery" | "autoShip">): "pr" | "push" {
  return project.delivery === "auto" ? (project.autoShip?.landing ?? "push") : project.delivery;
}

/** A saved project as save() takes it back (an auto project keeps its policy). */
export function projectInput(project: BoatProject): ProjectInput {
  const { autoShip: _policy, delivery, ...rest } = project;
  return { ...rest, ...(delivery === "auto" ? {} : { delivery }) };
}

/** Projects saved before a field existed get its default. */
function withDefaults(stored: BoatProject): BoatProject {
  const { neverPaidClaude, sandboxProvider, autoShip: _autoShip, checks: storedChecks, checksAt, dependencyInstall, ...project } = stored;
  // Checks that don't read as the owner saved them count as none: a policy approved with them then no longer covers it.
  const parsed = projectChecksSchema.safeParse(storedChecks ?? []);
  const checks = parsed.success && parsed.data.length > 0 ? parsed.data : null;
  return {
    ...project,
    ...(neverPaidClaude === true ? { neverPaidClaude: true } : {}),
    ...providerPick(sandboxProvider),
    ...(checks ? { checks } : {}),
    ...(typeof checksAt === "string" ? { checksAt } : {}),
    ...installPick(dependencyInstall),
    localBbProjectId: typeof project.localBbProjectId === "string" && project.localBbProjectId.length <= 200 ? project.localBbProjectId : null,
    workerMode: project.workerMode === "boat" ? "boat" : "chat",
    ...storedDelivery({ ...stored, checks: checks ?? [] }),
    protectedBranches: Array.isArray(project.protectedBranches) ? project.protectedBranches.filter((name) => typeof name === "string") : [],
    instructions: typeof project.instructions === "string" ? project.instructions : "",
    machineType: (MACHINE_TYPES as readonly unknown[]).includes(project.machineType) ? project.machineType : null,
    reviewer: ["codex", "claude", "none"].includes(project.reviewer ?? "") ? project.reviewer : null,
  };
}

export class ProjectStore {
  private readonly db: () => Database.Database;

  constructor(db: () => Database.Database) {
    this.db = db;
  }

  list(): BoatProject[] {
    // Insertion order (edits keep their place).
    return (this.db().prepare(`SELECT data FROM projects ORDER BY rowid`).all() as Row[]).map((row) => withDefaults(JSON.parse(String(row.data))));
  }

  get(id: string): BoatProject | null {
    const row = this.db().prepare(`SELECT data FROM projects WHERE id = ?`).get(id) as Row | undefined;
    return row === undefined ? null : withDefaults(JSON.parse(String(row.data)));
  }

  /** Find by id or (case-insensitive) name. */
  find(ref: string): BoatProject | null {
    const byId = this.get(ref.trim());
    if (byId !== null) return byId;
    const lower = ref.trim().toLowerCase();
    return this.list().find((project) => project.name.toLowerCase() === lower || project.id === slugify(ref)) ?? null;
  }

  /** The project whose main repo is this repo, if any. */
  forRepo(repo: string): BoatProject | null {
    const lower = repo.toLowerCase();
    return this.list().find((project) => project.repos[0]?.repo.toLowerCase() === lower) ?? null;
  }

  /** Called when a save revoked a project's auto-ship policy (its repos, base branches or checks changed): the audit and kill switch (src/auto-ship.ts). */
  onAutoRevoked: ((project: BoatProject, policy: AutoPolicy, reason: string) => void) | null = null;
  /**
   * Called when a save changed a project's own checks, or a project that had
   * some was removed (`removed`): the owner hears of it, always, whoever did
   * it (src/auto-ship.ts).
   */
  onChecksChanged: ((project: BoatProject, removed?: boolean) => void) | null = null;

  /**
   * Add or update a project. `checks` sets its own checks, and only the
   * owner's paths pass it (the CLI from their terminal, a config import);
   * left out, they stay as they are.
   */
  save(input: ProjectInput, options: { checks?: readonly ProjectCheck[] } = {}): BoatProject {
    const existing = input.id ? this.get(input.id) : null;
    let project = normalizeProject(input, existing, options.checks);
    const revoked = existing?.delivery === "auto" && existing.autoShip && project.delivery !== "auto" ? existing.autoShip : null;
    const checksChanged = !sameChecks(project.checks, existing?.checks);
    if (existing === null) {
      // New project: keep its id unique.
      let id = project.id;
      for (let n = 2; this.get(id) !== null; n += 1) id = `${project.id}-${n}`;
      project = { ...project, id };
    }
    this.db()
      .prepare(
        `INSERT INTO projects (id, data, created_at, updated_at) VALUES (@id, @data, @created, @updated)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run({ id: project.id, data: JSON.stringify(project), created: project.createdAt, updated: project.updatedAt });
    if (revoked) {
      // Every reason it no longer covers the project, so a change of the checks is never hidden behind another.
      const reasons = [input.delivery !== undefined ? `delivery set to ${project.delivery}` : null, inScope(revoked, project.repos) ? null : "its repos or base branches changed", checksChanged ? "its checks changed" : null];
      this.onAutoRevoked?.(project, revoked, reasons.filter((reason) => reason !== null).join(" and ") || "its checks changed");
    }
    if (checksChanged) this.onChecksChanged?.(project);
    return project;
  }

  /**
   * The owner's auto-ship policy: only src/auto-ship.ts calls this (turning it
   * on takes boat_delivery_policy's owner-message check; off and pause are
   * open to anyone). A policy covers exactly the repos and base branches it
   * was approved for. null turns auto off and goes back to the policy's
   * landing. Returns the saved project.
   */
  setAutoPolicy(id: string, policy: AutoPolicy | null): BoatProject {
    const existing = this.get(id);
    if (existing === null) throw new Error(`There is no project ${id}.`);
    const parsed = policy === null ? null : autoPolicySchema.parse(policy);
    if (parsed !== null && parsed.projectId !== id) throw new Error("This policy is for another project.");
    if (parsed !== null && !inScope(parsed, existing.repos)) throw new Error("This policy doesn't cover the project's repos and base branches.");
    if (parsed !== null && !covers(parsed, existing)) throw new Error("This policy doesn't cover the project's checks.");
    const { autoShip: _old, ...rest } = existing;
    const project: BoatProject = parsed === null
      ? { ...rest, delivery: landing(existing), updatedAt: new Date().toISOString() }
      : { ...rest, delivery: "auto", autoShip: parsed, updatedAt: new Date().toISOString() };
    this.db().prepare(`UPDATE projects SET data = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(project), project.updatedAt, id);
    return project;
  }

  delete(id: string): boolean {
    const existing = this.get(id);
    const result = this.db().prepare(`DELETE FROM projects WHERE id = ?`).run(id) as { changes: number | bigint };
    // Its own checks go with it: a project added again under its id is a new one, which earlier approvals don't cover.
    if (Number(result.changes) > 0 && existing?.checks?.length) this.onChecksChanged?.(existing, true);
    return Number(result.changes) > 0;
  }
}

/**
 * The project an orchestrator works on, as stored in its thread metadata:
 * a configured project, or a local bb project resolved to its GitHub repo.
 */
export interface OrchestratorProject {
  reviewer?: "codex" | "claude" | "none" | null;
  /** Snapshot for display and queued-policy comparisons; routing re-reads the saved project. */
  sandboxProvider?: string;
  sandboxSystem?: "linux" | "macos";
  id: string;
  name: string;
  repos: ProjectRepo[];
  environment: string | null;
  snapshot: string | null;
  protocolPath: string | null;
  workerMode: "chat" | "boat";
  delivery: "pr" | "push";
  protectedBranches: string[];
  instructions: string;
  source: "boat" | "local";
  /** For local projects: the bb project it came from. */
  bbProjectId: string | null;
}

export function toOrchestratorProject(project: BoatProject): OrchestratorProject {
  return {
    id: project.id,
    name: project.name,
    repos: project.repos,
    environment: project.environment,
    snapshot: project.snapshot,
    protocolPath: project.protocolPath,
    workerMode: project.workerMode,
    // Thread metadata any agent can write never says auto: whether a ship
    // goes automatically is read from the saved project (src/auto-ship.ts).
    delivery: landing(project),
    protectedBranches: project.protectedBranches,
    instructions: project.instructions,
    reviewer: project.reviewer ?? null,
    ...(project.sandboxProvider ? { sandboxProvider: project.sandboxProvider } : {}),
    ...(project.sandboxSystem ? { sandboxSystem: project.sandboxSystem } : {}),
    source: "boat",
    bbProjectId: project.localBbProjectId ?? null,
  };
}

const orchestratorProjectSchema = z.object({
  reviewer: z.enum(["codex", "claude", "none"]).nullable().optional(),
  sandboxProvider: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(),
  sandboxSystem: z.enum(["linux", "macos"]).optional(),
  id: z.string().min(1),
  name: z.string().min(1),
  repos: z.array(projectRepoSchema).min(1),
  environment: z.string().nullable(),
  snapshot: z.string().nullable(),
  protocolPath: z.string().nullable(),
  // Older orchestrator metadata has no workerMode: its projects were trusted.
  workerMode: z.enum(["chat", "boat"]).default("chat"),
  delivery: z.enum(["pr", "push"]).default("pr"),
  // Older orchestrator metadata has neither.
  protectedBranches: z.array(z.string()).max(50).default([]),
  instructions: z.string().max(MAX_PROJECT_INSTRUCTIONS).default(""),
  source: z.enum(["boat", "local"]),
  bbProjectId: z.string().nullable(),
});

/** Read a project from untrusted thread metadata (any agent can write it). */
export function parseOrchestratorProject(value: unknown): OrchestratorProject | null {
  const parsed = orchestratorProjectSchema.safeParse(value);
  if (!parsed.success) return null;
  try {
    return {
      ...parsed.data,
      repos: parsed.data.repos.map((entry) => ({
        repo: normalizeRepo(entry.repo),
        baseBranch: assertBranch(entry.baseBranch, "base branch"),
      })),
      protectedBranches: parseBranchList(parsed.data.protectedBranches.join(",")),
    };
  } catch {
    return null;
  }
}
