// One answer per Harbormaster decision at a time. answerDecision holds a
// decision while it delivers the owner's answer to the orchestrator's chat,
// so a near-simultaneous tap on another surface (Today, the overview, the
// chat tray) is refused instead of delivering a second answer, and the Team
// mirror waits before relaying an adopted ask's answer for it.
const delivering = new Set<string>();
/** How long a delivery may hold its decision before it gives up. */
export const DECISION_SEND_MS = 30_000;

/** Hold a decision for delivery; null when another answer holds it. Call the result to let go. */
export function holdDecision(id: string): (() => void) | null {
  if (delivering.has(id)) return null;
  delivering.add(id);
  let held = true;
  return () => {
    if (held) delivering.delete(id);
    held = false;
  };
}

/** An answer for this decision is being delivered right now. */
export const deliveringDecision = (id: string) => delivering.has(id);
