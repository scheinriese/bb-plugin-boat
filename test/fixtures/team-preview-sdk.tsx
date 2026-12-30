export * from "@get-bb/plugin-sdk/app";
// The read-only preview emulates a host with the default binding.
export const experimental_useCommandShortcut = undefined;
import type { TeamState } from "../../contract-team";
let state: TeamState;
export function setTeamFixture(value: TeamState) {
  state = value;
}
// Project settings → Delivery's auto-ship state (contract-auto.ts), for its scenes.
let autoShip: unknown;
export function setAutoShipFixture(value: unknown) {
  autoShip = value;
}
export const experimental_useRpcQuery = ({ method }: { method: string }) => ({
  data: method === "teamState" ? state : method === "autoShipState" ? autoShip : undefined,
  isFetching: false,
  refetch: async () => {},
});
export const experimental_useRpcMutation = () => ({
  isPending: false,
  mutate: async () => {
    throw new Error("Static fixture preview");
  },
});
// The static page has no composer; the page's script (scripts/team-held-preview-sdk.tsx) brings Nora's.
export const useComposers = () => [];
export const useBbNavigate = () => ({
  toThread() {},
  toPluginPanel() {},
  openUrl() {},
});
// Stand-ins for bb's icons, drawn as plain strokes for fixture screenshots.
const PATHS: Record<string, string> = {
  Lock: "M5 11V8a7 7 0 0 1 14 0v3M4 11h16v10H4z",
  Check: "M4 12.5l5 5L20 6.5",
  Clock: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 7v5l3 2",
  ArrowRight: "M4 12h16M14 6l6 6-6 6",
  TriangleAlert: "M12 3L2 21h20zM12 10v5M12 18v.5",
  ChevronRight: "M9 6l6 6-6 6",
  ArrowUpRight: "M7 17L17 7M8 7h9v9",
};
export const experimental_Icon = ({
  className,
  name,
}: {
  className?: string;
  name?: string;
}) =>
  name && PATHS[name] ? (
    <svg
      className={className}
      data-icon-root=""
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  ) : (
    <span className={className} aria-hidden="true" />
  );
