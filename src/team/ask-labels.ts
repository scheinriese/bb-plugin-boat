// What a ship ask's buttons say. A ship scope names Harbormaster tasks, so the
// plugin knows the outcome ("Ship to Web app main") better than the asking
// agent's words ("Approve", "Ship"); the owner reads it on the answer button
// and on the confirm, never cut off and never a placeholder such as "Apply
// this action". Pure, so the runtime, its one-time relabel pass and the
// preview share it.
import { askConfirmLabel, CONFIRM_LABEL_MAX, labelFields, optionLabel, type Ask } from "../../contract-team.ts";
import { SHIP_ACTION } from "./consent.ts";

/** One task a ship ask covers: its project's name (else its repo) and its base branch. */
export interface ShipTarget {
  project: string | null;
  baseBranch: string | null;
}

/** "Web app main": where the work lands, as the owner names it. */
const place = (target: ShipTarget) =>
  [target.project, target.baseBranch].filter(Boolean).join(" ") || "its base branch";

/**
 * The outcome of a ship ask's approval, whole however long its project or
 * branch: "Ship to Web app main" for one task; "Ship 3 tasks to Web app main"
 * when they land in one place, else "Ship 3 tasks to their base branches".
 */
export function shipOutcome(targets: readonly ShipTarget[]): string {
  if (targets.length <= 1) return `Ship to ${place(targets[0] ?? { project: null, baseBranch: null })}`;
  const places = new Set(targets.map(place));
  return places.size === 1
    ? `Ship ${targets.length} tasks to ${[...places][0]}`
    : `Ship ${targets.length} tasks to their base branches`;
}

type LabelledOption = { label: string; fullLabel?: string | null; tier: string; action: string };
type Labelled = Pick<Ask, "scope" | "confirmLabel"> & {
  options: readonly LabelledOption[];
  fullConfirmLabel?: string | null;
};

/**
 * A ship ask's labels as the plugin writes them: its one Confirm-tier answer
 * option and its confirm button say the outcome, whole (`fullLabel`,
 * `fullConfirmLabel`), with the bounded copies 0.3.0 reads. Null when it
 * isn't a ship ask, has no single such option, or already says it.
 */
export function shipLabels<T extends Labelled>(
  ask: T,
  targets: readonly ShipTarget[],
): { options: T["options"]; confirmLabel: string; fullConfirmLabel: string | null } | null {
  if (ask.scope?.actionClass !== SHIP_ACTION || targets.length === 0) return null;
  const approving = ask.options.filter((o) => o.tier === "confirm" && o.action === "answer");
  if (approving.length !== 1) return null;
  const outcome = shipOutcome(targets);
  if (optionLabel(approving[0]) === outcome && askConfirmLabel(ask) === outcome) return null;
  const option = labelFields(outcome);
  const confirm = labelFields(outcome, CONFIRM_LABEL_MAX);
  return {
    options: ask.options.map((o) =>
      o === approving[0] ? { ...o, label: option.label, fullLabel: option.full } : o,
    ) as T["options"],
    confirmLabel: confirm.label,
    fullConfirmLabel: confirm.full,
  };
}
