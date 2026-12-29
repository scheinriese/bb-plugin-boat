import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { Toaster } from "sonner";
import type { TeamState } from "../contract-team";
import { TeamAskTray } from "../web/team";
import { setTeamClock } from "../web/team-asks-logic";

function Fixture() {
  const [state, setState] = useState<TeamState | null>(null);
  useEffect(() => {
    const refresh = async () => {
      const response = await fetch(`/fixture/state?id=${document.body.dataset.fixture}`);
      const next = await response.json() as TeamState;
      setTeamClock(() => Date.parse(next.now));
      setState(next);
    };
    void refresh();
    const timer = setInterval(refresh, 250);
    window.addEventListener("fixture-changed", refresh);
    return () => { clearInterval(timer); window.removeEventListener("fixture-changed", refresh); };
  }, []);
  // bb's own toasts (Clear all's Undo), as the host draws them.
  const theme = document.documentElement.classList.contains("dark") ? "dark" : "light";
  return <>{state && <TeamAskTray state={state} />}<Toaster theme={theme} position="bottom-right" /></>;
}
createRoot(document.querySelector(".preview-banner-slot")!).render(<Fixture />);
