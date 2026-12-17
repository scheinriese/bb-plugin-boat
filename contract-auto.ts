// Auto delivery (docs/team/SPEC.md §5.12), shared by the app and server; no
// runtime SDK or node imports here.
import type { defineRpcContract as DefineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { autoPolicySchema } from "./contract-consent.ts";

const defineRpcContract = ((contract: unknown) => contract) as typeof DefineRpcContract;

/** The delivery's name wherever it's offered. */
export const AUTO_DELIVERY_LABEL = "Ships automatically after independent review";

/** Where the kill switches live (Pause, Turn off, Pause all), for refusals, notices and the protocol. */
export const autoSettingsPath = (project: string) => `Settings → Plugins → Harbormaster → Projects → ${project} → Delivery`;

/**
 * What the owner says in the project's orchestrator chat to turn it on (or
 * resume it). bb can't tell a tap in its app from a CLI client, so no
 * settings switch turns auto-ship on: only the owner's own words do.
 */
export const AUTO_ON_PHRASE = "Turn on auto-ship";

/**
 * One line of a project's auto-ship audit: the policy turned on, off, paused
 * or resumed, and each automatic ship or merge with what the plugin verified
 * (the task, head, base, the review task and the checks).
 */
export const autoShipEntrySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: z.enum(["on", "off", "paused", "resumed", "paused-all", "shipped", "merged", "stopped", "failed", "undone", "undo-failed"]),
  at: z.string(),
  /**
   * settings: a kill switch or Undo in the app; chat: the owner's words in the
   * orchestrator chat; chief: the owner's words in the chief's chat (a policy
   * change, or a ship or merge they approved there, docs/team/SPEC.md §5.13);
   * agent: an agent made it stricter; plugin: the plugin.
   */
  by: z.enum(["settings", "chat", "chief", "agent", "plugin"]),
  taskId: z.string().nullable(),
  title: z.string().nullable(),
  repo: z.string().nullable(),
  baseBranch: z.string().nullable(),
  /** What shipped: the task's head (push), or the pull request's head (pr). */
  head: z.string().nullable(),
  /** The base it went onto, as the approving review recorded it. */
  base: z.string().nullable(),
  /** What the base branch points at after it: the pushed head (push); null for a merge. */
  landedSha: z.string().nullable(),
  prUrl: z.string().nullable(),
  reviewTaskId: z.string().nullable(),
  checks: z.array(z.object({ name: z.string(), state: z.string() })).nullable(),
  policyId: z.string().nullable(),
  /** The owner's message (chat) or consent record (Undo) behind a change. */
  ref: z.string().nullable(),
  detail: z.string().nullable(),
  /** Undo: when, and the revert commit or revert pull request. */
  undoneAt: z.string().nullable(),
  undoRef: z.string().nullable(),
});
export type AutoShipEntry = z.infer<typeof autoShipEntrySchema>;

/**
 * An automatic ship on its way: the plugin running the checks (push), its
 * 30-second hold, then the last checks up to the push. A kill switch stops it
 * in any of them.
 */
export const heldAutoShipSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  projectId: z.string(),
  phase: z.enum(["checks", "hold", "shipping"]),
  /** The hold's end (hold), else null. */
  until: z.string().nullable(),
});

export const autoShipProjectSchema = z.object({
  projectId: z.string(),
  name: z.string(),
  baseBranch: z.string(),
  /** How its tasks land: commits shipped (push) or pull requests merged (pr). */
  landing: z.enum(["pr", "push"]),
  policy: autoPolicySchema.nullable(),
  /** off; starting: in its hold; on; paused: Pause, or Pause all (the owner's words in the chat resume it). */
  state: z.enum(["off", "starting", "on", "paused"]),
  held: z.array(heldAutoShipSchema),
  /** The project's orchestrator chat, where the owner turns it on or resumes it; null: none yet. */
  orchestratorThreadId: z.string().nullable(),
});
export type AutoShipProject = z.infer<typeof autoShipProjectSchema>;

export const autoShipStateSchema = z.object({
  holdSeconds: z.number(),
  projects: z.array(autoShipProjectSchema),
  /** Newest first. */
  entries: z.array(autoShipEntrySchema),
});
export type AutoShipState = z.infer<typeof autoShipStateSchema>;

const project = z.object({ projectId: z.string().min(1) });

export const autoShipRpcContract = defineRpcContract({
  /** Refreshes with the projects (the server's changed() invalidates "boat:projects"). */
  autoShipState: { input: z.object({ projectId: z.string().optional() }), output: autoShipStateSchema, tags: () => ["boat:projects"] },
  // No method turns auto-ship on or resumes it: bb can't tell a tap in its app
  // from a CLI client, so only the owner's own words in the project's
  // orchestrator chat do (boat_delivery_policy).
  /** Stricter, so anyone: back to per-item OKs (Cancel during the hold too). */
  disableAutoShip: { input: project, output: autoShipProjectSchema },
  /** Stricter, so anyone: this project's kill switch, instant, ships on their way included. */
  pauseAutoShip: { input: project, output: autoShipProjectSchema },
  /** Stricter, so anyone: pause every project's auto-ship at once. */
  pauseAllAutoShips: { input: z.object({}), output: z.object({ paused: z.number() }) },
  /** The owner's tap: a revert commit on the base (push) or a revert pull request (pr); never a force-push. */
  undoAutoShip: { input: z.object({ entryId: z.string().min(1) }), output: autoShipEntrySchema },
});

const projectCheckSchema = z.object({ name: z.string(), command: z.string() });
/**
 * A project's own checks as proposed, waiting for the owner's approval
 * (src/check-proposals.ts): what the tray and Your move show, exactly. `hash`
 * names exactly this proposal in an approval; `current` is what it replaces.
 */
export const checkProposalSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  checks: z.array(projectCheckSchema).max(8),
  current: z.array(projectCheckSchema).max(8),
  hash: z.string(),
  at: z.string(),
  /** A tap approved it: it applies then, unless it's cancelled first (null: not approved yet). */
  heldUntil: z.string().nullable().default(null),
});
export type CheckProposalView = z.infer<typeof checkProposalSchema>;

/** A project's proposed checks (docs/team/SPEC.md §5.12). Proposing is bb's CLI (`--check`); applying is the owner's alone. */
export const checksRpcContract = defineRpcContract({
  /**
   * The owner's tap: exactly this proposal (its id and hash), while it's
   * still the one waiting, applies after a 30-second hold with Cancel and an
   * always-sent notice. A UI handler that mints its consent record.
   */
  approveChecks: {
    input: z.object({ proposalId: z.string().min(1).max(100), hash: z.string().min(1).max(100) }),
    output: z.object({ projectId: z.string(), projectName: z.string(), heldUntil: z.string() }),
  },
  /** Cancel a tapped approval in its hold: anyone (it's stricter), and the proposal stays waiting. */
  cancelChecks: { input: z.object({ proposalId: z.string().min(1).max(100) }), output: z.object({ ok: z.literal(true) }) },
  /** Withdraw a proposal: anyone, nothing changes. */
  declineChecks: { input: z.object({ proposalId: z.string().min(1).max(100) }), output: z.object({ ok: z.literal(true) }) },
});
