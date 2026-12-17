// Whether a started task does the work a waiting request asked for
// (src/start-queue.ts). A waiting request must never start a second task for
// work that already started another way: the owner chose another agent, or a
// lead dispatched the same work again.
import { normalizeRepo } from "./providers/boat/api.ts";
import type { QueuedInput } from "./start-queue-store.ts";
import type { Task } from "./store.ts";

/** What a task in the registry shows of its work. */
export type StartedWork = Pick<Task, "id" | "title" | "role" | "brief" | "repo" | "branch" | "baseBranch" | "parentTaskId" | "orchestratorThreadId" | "prUrl" | "provider"> & { sandboxSystem?: "linux" | "macos" };
/** A queued child request's parent: where its work lands. */
export type ParentWork = (Pick<Task, "repo" | "baseBranch"> & { sandboxSystem?: "linux" | "macos" }) | null;
export type WorkMatch = "same" | "similar";

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const titleKey = (text: string) => text.toLowerCase().replace(/\s+/g, "");
function repoKey(repo: string | null | undefined): string | null {
  if (!repo?.trim()) return null;
  try { return normalizeRepo(repo).toLowerCase(); } catch { return repo.trim().toLowerCase(); }
}

/**
 * The request's parent, repository and base branch, resolved as
 * BoatService.prepareTask resolves them, must be the task's (and so must a
 * PR both name): other ones are other work. Then "same": the same title and
 * brief, role and system (and branch and PR when the request names them), so
 * only the agent or how it runs differs. "similar": the same title, or with
 * briefAlone the same brief under another title. That may be other work, so
 * the owner decides. briefAlone is for a start from outside the queue (a lead
 * renaming work it dispatches again); queued requests may batch one brief
 * under several titles. Callers scope this to the requesting chat.
 */
export function workMatch(input: QueuedInput, parent: ParentWork, task: StartedWork, briefAlone = false): WorkMatch | null {
  if ((input.parentTaskId ?? null) !== (task.parentTaskId ?? null)) return null;
  const repo = input.repo?.trim() ? repoKey(input.repo) : repoKey(parent?.repo ?? input.project?.repos[0]?.repo);
  if (repo !== repoKey(task.repo)) return null;
  const projectBase = repo === null ? null : input.project?.repos.find(entry => repoKey(entry.repo) === repo)?.baseBranch;
  const base = input.baseBranch?.trim() || parent?.baseBranch || projectBase || null;
  if (base !== (task.baseBranch ?? null)) return null;
  const pr = input.pr?.trim() || null;
  if (pr && /^https:\/\//.test(pr) && task.prUrl && pr !== task.prUrl) return null;
  const system = parent ? parent.sandboxSystem ?? "linux" : input.sandboxSystem ?? input.project?.sandboxSystem ?? "linux";
  const brief = flat(input.brief) === flat(task.brief), title = titleKey(input.title) === titleKey(task.title);
  const same = title && brief && input.role === task.role && system === (task.sandboxSystem ?? "linux")
    && (!input.branch?.trim() || input.branch.trim() === task.branch)
    && (!pr || pr === task.prUrl);
  if (same) return "same";
  return title || (briefAlone && brief) ? "similar" : null;
}
