// Team's own chats, which can't manage a project's tasks (become an
// orchestrator): the ⋯ menu and the task strip don't offer it there
// (rpc threadRoles: { kind: "team" }), and runtime.setOrchestrator refuses it.
import type { TeamStore } from "./store.ts";

/** Why a Team chat can't manage a project's tasks, and what to do instead. */
export const TEAM_CHAT_REFUSAL = {
  message: "This is one of Team's chats, so it can't manage a project's tasks.",
  hint: "Team already routes its work. Use a chat outside Team, or start a new orchestrator.",
};

/**
 * Team's chats: the chief's and every specialist's home chat, now and before
 * (archived members too), and the chats assignments run in, whether or not
 * Team is on. A project lead's chat isn't one: it's a lead because it manages
 * a project's tasks, so it can stop and start again like any orchestrator.
 */
export function teamChatIds(team: Pick<TeamStore, "list">): Set<string> {
  const ids = new Set<string>();
  const leads = new Set<string>();
  for (const member of team.list("member")) {
    const homes = [...(member.homeThreadId ? [member.homeThreadId] : []), ...member.previousHomeThreadIds];
    for (const id of homes) (member.kind === "project-lead" ? leads : ids).add(id);
  }
  for (const assignment of team.list("assignment")) if (assignment.threadId) ids.add(assignment.threadId);
  for (const id of leads) ids.delete(id);
  return ids;
}
