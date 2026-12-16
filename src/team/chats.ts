// Team's own chats, which never offer to manage a project's tasks: the ⋯ menu
// and the task strip leave "Manage tasks from this chat…" out there
// (rpc threadRoles: { kind: "team" }), and runtime.setOrchestrator refuses to
// make most of them orchestrators.
import type { TeamStore } from "./store.ts";

/** Why a Team chat can't manage a project's tasks, and what to do instead. */
export const TEAM_CHAT_REFUSAL = {
  message: "This is one of Team's chats, so it can't manage a project's tasks.",
  hint: "Team already routes its work. Use a chat outside Team, or start a new orchestrator.",
};

/**
 * all: Team's chats. Every member's home chat, now and before (the chief's,
 * specialists' and project leads', archived members too), and the chats
 * assignments run in, whether or not Team is on. The UI never offers Manage
 * tasks there.
 *
 * refused: the ones runtime.setOrchestrator refuses, which is all of them but
 * project leads' home chats. A lead is a lead because its chat manages a
 * project's tasks, and Team adopts it again when that chat is an orchestrator
 * again, so code may still turn one back on.
 */
export function teamChats(team: Pick<TeamStore, "list">): { all: Set<string>; refused: Set<string> } {
  const all = new Set<string>();
  const leads = new Set<string>();
  for (const member of team.list("member")) {
    const homes = [...(member.homeThreadId ? [member.homeThreadId] : []), ...member.previousHomeThreadIds];
    for (const id of homes) {
      all.add(id);
      if (member.kind === "project-lead") leads.add(id);
    }
  }
  for (const assignment of team.list("assignment")) if (assignment.threadId) all.add(assignment.threadId);
  return { all, refused: new Set([...all].filter((id) => !leads.has(id))) };
}
