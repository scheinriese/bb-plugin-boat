// What a ship ask's buttons say. A ship scope names Harbormaster tasks, so the
// plugin knows the outcome ("Ship to Web app main") better than the asking
// agent's words ("Approve", "Ship"); the owner reads it on the answer button
// and on the confirm, never cut off and never a placeholder such as "Apply
// this action". Pure, so the runtime, its one-time relabel pass and the
// preview share it.
import type { Ask } from "../../contract-team.ts";
import { SHIP_ACTION } from "./consent.ts";

/** The labels bound the schema keeps (contract-team optionSchema, askInputSchema). */
const LABEL_MAX = 100;
const CONFIRM_MAX = 120;

/** One task a ship ask covers: its project's name (else its repo) and its base branch. */
export interface ShipTarget {
  project: string | null;
  baseBranch: string | null;
}

const clip = (text: string, max: number) =>
  text.length <= max ? text : text.slice(0, max - 1).trimEnd() + "…";
/** "Web app main": where the work lands, as the owner names it. */
const place = (target: ShipTarget) =>
  [target.project, target.baseBranch].filter(Boolean).join(" ") || "its base branch";

/**
 * The outcome of a ship ask's approval: "Ship to Web app main" for one task;
 * "Ship 3 tasks to Web app main" when they land in one place, else "Ship 3
 * tasks to their base branches".
 */
export function shipOutcome(targets: readonly ShipTarget[]): string {
  if (targets.length <= 1) return clip(`Ship to ${place(targets[0] ?? { project: null, baseBranch: null })}`, LABEL_MAX);
  const places = new Set(targets.map(place));
  return clip(
    places.size === 1
      ? `Ship ${targets.length} tasks to ${[...places][0]}`
      : `Ship ${targets.length} tasks to their base branches`,
    LABEL_MAX,
  );
}

type Labelled = Pick<Ask, "scope" | "options" | "confirmLabel">;

/**
 * A ship ask's labels as the plugin writes them: its one Confirm-tier answer
 * option and its confirm button say the outcome. Null when it isn't a ship
 * ask, has no single such option, or already says it.
 */
export function shipLabels<T extends Labelled>(
  ask: T,
  targets: readonly ShipTarget[],
): Pick<T, "options" | "confirmLabel"> | null {
  if (ask.scope?.actionClass !== SHIP_ACTION || targets.length === 0) return null;
  const approving = ask.options.filter((o) => o.tier === "confirm" && o.action === "answer");
  if (approving.length !== 1) return null;
  const outcome = shipOutcome(targets);
  const confirmLabel = clip(outcome, CONFIRM_MAX);
  if (approving[0].label === outcome && ask.confirmLabel === confirmLabel) return null;
  return {
    options: ask.options.map((o) => (o === approving[0] ? { ...o, label: outcome } : o)) as T["options"],
    confirmLabel,
  };
}
