// Auto delivery (docs/team/SPEC.md §5.12), shared by the app and server; no
// runtime SDK or node imports here.
import type { defineRpcContract as DefineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { autoPolicySchema } from "./contract-consent.ts";

const defineRpcContract = ((contract: unknown) => contract) as typeof DefineRpcContract;

/** The delivery's name wherever it's offered. */
export const AUTO_DELIVERY_LABEL = "Ships automatically after independent review";

/** Where the switch lives, for refusals, notices and the protocol. */
export const autoSettingsPath = (project: string) => `Settings → Plugins → Harbormaster → Projects → ${project} → Delivery`;

/**
 * One line of a project's auto-ship audit: the policy turned on, off, paused
 * or resumed, and each automatic ship or merge with what the plugin verified
 * (the task, head, base, the review task and the checks).
 */
export const autoShipEntrySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: z.enum(["on", "off", "paused", "resumed", "paused-all", "resumed-all", "shipped", "merged", "stopped", "failed", "undone", "undo-failed"]),
  at: z.string(),
  /** settings: the owner's switch; chat: the owner's words in the orchestrator chat; agent: an agent made it stricter; plugin: the plugin. */
  by: z.enum(["settings", "chat", "agent", "plugin"]),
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
  /** The owner's consent record (settings) or message (chat) behind a change. */
  ref: z.string().nullable(),
  detail: z.string().nullable(),
  /** Undo: when, and the revert commit or revert pull request. */
  undoneAt: z.string().nullable(),
  undoRef: z.string().nullable(),
});
export type AutoShipEntry = z.infer<typeof autoShipEntrySchema>;

/** An automatic ship waiting out its 30-second hold. */
export const heldAutoShipSchema = z.object({ taskId: z.string(), title: z.string(), projectId: z.string(), until: z.string() });

export const autoShipProjectSchema = z.object({
  projectId: z.string(),
  name: z.string(),
  baseBranch: z.string(),
  /** How its tasks land: commits shipped (push) or pull requests merged (pr). */
  landing: z.enum(["pr", "push"]),
  policy: autoPolicySchema.nullable(),
  /** off; starting: in its hold; on; paused: this project's switch, or Pause all. */
  state: z.enum(["off", "starting", "on", "paused"]),
  held: z.array(heldAutoShipSchema),
});
export type AutoShipProject = z.infer<typeof autoShipProjectSchema>;

export const autoShipStateSchema = z.object({
  /** When every project's auto-ship was paused; null: not paused. */
  pausedAll: z.string().nullable(),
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
  /** The owner's tap (its consent record): auto turns on after the 30-second hold, with a push notice. */
  enableAutoShip: { input: project, output: autoShipProjectSchema },
  /** Stricter, so anyone: back to per-item OKs (Cancel during the hold too). */
  disableAutoShip: { input: project, output: autoShipProjectSchema },
  /** Stricter, so anyone: this project's kill switch, instant, held ships included. */
  pauseAutoShip: { input: project, output: autoShipProjectSchema },
  /** The owner's tap: on again, after a new 30-second hold. */
  resumeAutoShip: { input: project, output: autoShipProjectSchema },
  /** Stricter, so anyone: every project's kill switch. */
  pauseAllAutoShips: { input: z.object({}), output: z.object({ pausedAll: z.string().nullable() }) },
  /** The owner's tap. */
  resumeAllAutoShips: { input: z.object({}), output: z.object({ pausedAll: z.string().nullable() }) },
  /** The owner's tap: a revert commit on the base (push) or a revert pull request (pr); never a force-push. */
  undoAutoShip: { input: z.object({ entryId: z.string().min(1) }), output: autoShipEntrySchema },
});
