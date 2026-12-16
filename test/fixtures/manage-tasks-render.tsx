// The real task strip (ThreadSegmentDetails, expanded) and the plugin's ⋯ menu
// items for one chat, as text, for test/entry-points.test.ts.
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskDto, ThreadRoleDto } from "../../contract";
import { registerEntryPoints } from "../../web/entry-points";
import { ThreadSegmentDetails } from "../../web/thread-surfaces";
import { setManageTasksFixture } from "./manage-tasks-sdk";

type Registration = Record<string, any>;
const actions: Registration[] = [];
const slots = new Proxy({}, {
  get: (_target, name) => (registration: Registration) => {
    if (name === "experimental_threadAction") actions.push(registration);
  },
});
registerEntryPoints({ slots, composer: { customize() {} }, commands: { register() {} } } as never);

function MenuItems({ threadId }: { threadId: string }) {
  const thread = { id: threadId, projectId: "proj_web", archivedAt: null, title: "Chat" };
  const items = actions
    .filter((action) => action.placement !== "header")
    .map((action) => action.item({ thread, data: action.useData({ threadIds: [threadId], experimental_threads: [thread] }), navigate: {} }))
    .filter(Boolean) as { label: string }[];
  return <ul>{items.map((item) => <li key={item.label}>{item.label}</li>)}</ul>;
}

/** What the chat shows: its expanded task strip and its ⋯ menu items. */
export function renderChat(threadId: string, role: ThreadRoleDto, tasks: TaskDto[]): { strip: string; menu: string } {
  setManageTasksFixture({ [threadId]: role }, { [threadId]: tasks });
  const strip = renderToStaticMarkup(
    <ThreadSegmentDetails threadId={threadId} projectId="proj_web" environment={null} segments={[]} isExpanded onToggle={() => {}} />,
  );
  return { strip, menu: renderToStaticMarkup(<MenuItems threadId={threadId} />) };
}
