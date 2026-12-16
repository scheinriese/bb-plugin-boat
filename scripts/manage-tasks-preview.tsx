// The real task strip, ⋯ menu entries and Manage tasks dialog in a stand-in
// chat pane, for before/after captures (scripts/manage-tasks-preview-server.mjs).
// The menu's own bb rows (Rename, Pin, Archive) and the pane are stand-ins;
// everything the plugin registers comes from registerEntryPoints as it is.
import { useEffect, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { registerEntryPoints } from "../web/entry-points";
import { ThreadSegmentAction, ThreadSegmentDetails, ThreadSegmentSummary } from "../web/thread-surfaces";
import { PROJECT_ID, THREAD } from "./manage-tasks-preview-sdk";

const params = new URLSearchParams(location.search);
const scene = params.get("scene") ?? "strip";

// ------------------------------------------------ what the plugin registers
type Registration = Record<string, any>;
const banners: ComponentType[] = [];
const actions: Registration[] = [];
let Overlay: ComponentType | null = null;
const slots = new Proxy({}, {
  get: (_target, name) => (registration: Registration) => {
    if (name === "experimental_appOverlay") Overlay = registration.component;
    if (name === "experimental_threadAction") actions.push(registration);
  },
});
registerEntryPoints({
  slots,
  composer: { customize: (entry: Registration) => { for (const banner of entry.banners ?? []) banners.push(banner.component); } },
  commands: { register: () => {} },
} as never);

const thread = { id: THREAD, projectId: PROJECT_ID, archivedAt: null, title: "Checkout fixes" };
const navigate = { toThread() {}, toPluginPanel() {}, toCompose() {} };
type Item = { label: string; icon?: string; run: () => void };
/** The plugin's ⋯ menu items for this chat, as bb asks for them. */
function useMenuItems(): Item[] {
  return actions
    .filter((action) => action.placement !== "header")
    .map((action) => action.item({ thread, data: action.useData({ threadIds: [THREAD], experimental_threads: [thread] }), navigate }))
    .filter(Boolean);
}

// ------------------------------------------------------------- the pane
// toggleRef and collapseRef are required from SDK 0.6.205 on; a spread passes them on older SDKs too.
const segment = { threadId: THREAD, projectId: PROJECT_ID, environment: null, segments: [], onToggle() {}, toggleRef() {}, collapseRef() {} };

function Pane({ expanded, menu }: { expanded: boolean; menu?: ReactNode }) {
  return (
    <div className="mtp-pane">
      <div className="mtp-header">
        <span className="mtp-title">Checkout fixes</span>
        <span className={`mtp-more ${menu ? "on" : ""}`}><Icon name="MoreHorizontal" className="size-4" /></span>
        {menu}
      </div>
      <div className="mtp-messages">
        <div className="mtp-bubble">Fix the six checkout bugs from the list, one task each.</div>
        <div className="mtp-reply"><div className="mtp-meta">Worked for 6s</div>
          Started 6 tasks, one per bug. Each runs in its own sandbox; you can follow it in its chat under this one.</div>
      </div>
      <div className="mtp-dock">
        <div className="mtp-context">
          <div className="mtp-context-row">
            <ThreadSegmentSummary {...segment} isExpanded={expanded} />
            <ThreadSegmentAction {...segment} isExpanded={expanded} />
          </div>
          {expanded ? <div className="mtp-context-details"><ThreadSegmentDetails {...segment} isExpanded /></div> : null}
        </div>
        {banners.map((Banner, index) => <Banner key={index} />)}
        <div className="mtp-composer"><div className="mtp-placeholder">Ask for a follow-up</div>
          <div className="mtp-bar"><Icon name="Plus" className="size-4" /><span>Opus 5.5</span><span className="mtp-send"><Icon name="ArrowUp" className="size-4" /></span></div></div>
      </div>
      {Overlay ? <Overlay /> : null}
    </div>
  );
}

/** bb's ⋯ menu: its own rows (stand-ins), then the plugin's group. */
function Menu() {
  const items = useMenuItems();
  return (
    <div className="mtp-menu" role="menu">
      {[["Pencil", "Rename"], ["Pin", "Pin"], ["Archive", "Archive"]].map(([icon, label]) => (
        <div key={label} className="mtp-item"><Icon name={icon!} className="size-4" />{label}</div>
      ))}
      {items.length > 0 ? <><div className="mtp-sep" /><div className="mtp-group">Cloud agents</div></> : null}
      {items.map((item) => <div key={item.label} className="mtp-item plugin"><Icon name={item.icon ?? "Workflow"} className="size-4" />{item.label}</div>)}
    </div>
  );
}

/** Opens the dialog the way the menu does: its own run(). */
function OpenDialog() {
  const items = useMenuItems();
  const first = items[0];
  useEffect(() => { first?.run(); }, [first?.label]);
  return null;
}

function App() {
  if (scene === "menu") return <Pane expanded={false} menu={<Menu />} />;
  if (scene === "dialog") return <><Pane expanded={false} /><OpenDialog /></>;
  return <Pane expanded />;
}

createRoot(document.getElementById("root")!).render(<App />);
