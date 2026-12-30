// The one source of the owner's consent (docs/team/SPEC.md §5.11, §5.13).
//
// Trust comes from which code path runs, never from a field in the input. bb
// calls a plugin's UI RPC handler (bb.rpc.register) when the owner taps or
// clicks in its app, on the desktop or the phone through bb's remote access.
// That's how the overview's Ship and Merge reach the plugin, and the tray's
// taps use the same handlers. Agent tools are registered apart, with
// bb.agents.registerTool: they never receive `owner`, and the engine accepts
// only a record minted here during an RPC call, so no tool call can make one.
//
// What this can't tell apart: bb gives an RPC handler only "another plugin"
// or "a client", and the bb app, the `bb` CLI and agents are all clients. A
// shell with `bb plugin rpc call` reaches these handlers as the app does,
// exactly as it reaches the overview's Ship (§5.6, check A).
//
// The second channel is the owner's own words in the chief's home chat
// (§5.13). src/team/chief-consent.ts reads bb's own record of the turn (who
// started it, from which chat, through which client) and the chat's latest
// message, checks the whole message names the item, and only then registers
// the message here (heardFromOwner). chiefConsent mints a record only for a
// registered message, so no tool input, relay or stored copy can make one.
//
// The third is a tap the owner makes in the tray, proven by a message bb's
// own composer sent (gestureTap). An RPC call alone can't tell the app from
// the CLI, so a tap on an ask, or Clear all, first opens a one-time request
// (src/team/gestures.ts); the tray sends its words through the chief home
// chat's composer with the request's id (the composer's submit); and bb's
// dispatch hook hands the plugin that id paired with the plugin's own id
// (experimental_submission), with who sent it and how. Only a message the
// owner sent there, from no other chat, by no plugin, not through bb's CLI
// or SDK, with the request's exact words, mints a gesture tap. The bb CLI
// sends messages with no submission, so no shell can make one.
import { randomUUID } from "node:crypto";
import type { BbPluginApi, ExperimentalPluginRpcHandlersWithContext, PluginRpcContract } from "@get-bb/plugin-sdk";
import { CHIEF_CHAT_PROVENANCE, type ConsentSubject, type OwnerConsent } from "../contract-consent.ts";

export const NOT_OWNER = "Only the owner's tap in bb can approve this";

const minted = new WeakSet<object>();
/** Taps handed to another plugin's call (bb.sdk.plugins.callRpc): they refuse. */
const fromPlugins = new WeakSet<OwnerTap>();

/** What a UI RPC handler gets: the owner's consent to one subject, made now. */
export interface OwnerTap {
  consent(subject: ConsentSubject): OwnerConsent;
}

type Context = { experimental_caller?: { kind: string } } | undefined;
type WithContext<C extends PluginRpcContract> = ExperimentalPluginRpcHandlersWithContext<C>;
/** The contract's handlers, with the OwnerTap where bb passes its context. */
export type OwnerRpcHandlers<C extends PluginRpcContract> = {
  [M in keyof C]: (input: Parameters<WithContext<C>[M]>[0], owner: OwnerTap) => ReturnType<WithContext<C>[M]>;
};

/**
 * bb.rpc.register for UI methods that may carry the owner's consent. Each
 * call gets its own OwnerTap, named after the method; another plugin calling
 * through bb.sdk.plugins.callRpc gets one that refuses.
 */
export function registerOwnerRpc<C extends PluginRpcContract>(
  bb: BbPluginApi,
  contract: C,
  handlers: OwnerRpcHandlers<C>,
): void {
  const wrapped: Record<string, (input: unknown, context: Context) => unknown> = {};
  for (const [method, handler] of Object.entries(handlers) as [string, (input: unknown, owner: OwnerTap) => unknown][])
    wrapped[method] = (input, context) => handler(input, tap(method, context));
  bb.rpc.register(contract, wrapped as never);
}

/**
 * One UI method in a contract registered with bb.rpc.register alongside
 * methods that carry no consent (answerDecision in src/rpc.ts). It gets its
 * OwnerTap exactly as registerOwnerRpc's methods do.
 */
export function ownerHandler<I, R>(via: string, handler: (input: I, owner: OwnerTap) => R): (input: I, context?: Context) => R {
  return (input, context) => handler(input, tap(via, context));
}

function tap(via: string, context: Context): OwnerTap {
  const owner: OwnerTap = {
    consent(subject) {
      if (context?.experimental_caller?.kind === "plugin") throw new Error(NOT_OWNER);
      const record: OwnerConsent = {
        id: `oc_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
        channel: "bb-ui",
        via,
        subject: { ...subject },
        at: new Date().toISOString(),
        words: null,
      };
      minted.add(record);
      return record;
    },
  };
  if (context?.experimental_caller?.kind === "plugin") fromPlugins.add(owner);
  return owner;
}

/**
 * Refuse another plugin's call before it touches a tray tap's request: a
 * plugin that saw the request's id can neither use it nor use it up.
 */
export function refusePlugins(owner: OwnerTap): void {
  if (fromPlugins.has(owner)) throw new Error(NOT_OWNER);
}

/** A dispatch, as bb's message.dispatch hook describes it (the fields a gesture tap reads). */
export interface SubmissionContext {
  thread: { id: string };
  attempt: string;
  initiator: string;
  senderThreadId: string | null;
  origin?: string | null;
  originPluginId?: string | null;
  input: { text: string };
  queuedMessages?: readonly unknown[];
  experimental_submission?: { pluginId: string; data: unknown } | null;
}

/** What a gesture tap was opened for: the chat, the exact words, and the request's id. */
export interface GestureExpectation {
  /** This plugin's id (bb.pluginId): bb pairs the submission's data with the id of the plugin that submitted it. */
  pluginId: string;
  threadId: string;
  requestId: string;
  text: string;
}

/** The request id a submission of this plugin's names, or null. */
export function submittedGesture(context: Pick<SubmissionContext, "experimental_submission">, pluginId: string): string | null {
  const submission = context.experimental_submission;
  if (!submission || submission.pluginId !== pluginId) return null;
  const data = submission.data as { boatGesture?: unknown } | null;
  return typeof data === "object" && data !== null && typeof data.boatGesture === "string" ? data.boatGesture : null;
}

/** Why this dispatch isn't the owner's tap for this request; null when it is. */
export function notOwnersGesture(context: SubmissionContext, expected: GestureExpectation): string | null {
  if (submittedGesture(context, expected.pluginId) !== expected.requestId) return "not sent from the tray";
  if (context.thread.id !== expected.threadId) return "sent in another chat";
  if (context.initiator !== "user" || context.senderThreadId !== null) return "not sent by the owner";
  // bb names the plugin on a message a plugin sends; the owner's own carry none (or, for a submit, this plugin's).
  if (context.originPluginId && context.originPluginId !== expected.pluginId) return "sent by another plugin";
  if (context.origin === "cli" || context.origin === "sdk" || context.origin === "plugin" || context.origin === "mixed") return "not sent from bb's app";
  if ((context.queuedMessages?.length ?? 0) > 0) return "not a fresh message";
  if (context.input.text.trim() !== expected.text.trim()) return "its words changed";
  return null;
}

/**
 * The owner's tap, proven by their composer's message (see the top of this
 * file): an OwnerTap for the UI method `via`, whose records name the message
 * that proved it (`gesture`), or why not. Its only caller is the dispatch
 * hook (src/team/gestures.ts).
 */
export function gestureTap(context: SubmissionContext, expected: GestureExpectation, via: string): OwnerTap | string {
  const refused = notOwnersGesture(context, expected);
  if (refused !== null) return refused;
  return {
    consent(subject) {
      const record: OwnerConsent = {
        id: `oc_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
        channel: "bb-ui",
        via,
        subject: structuredClone(subject),
        at: new Date().toISOString(),
        words: null,
        gesture: { threadId: expected.threadId, requestId: expected.requestId },
      };
      minted.add(record);
      gestured.add(record);
      return record;
    },
  };
}

const gestured = new WeakSet<object>();

/** Was this record minted by a gesture tap (the owner's composer message), not by an RPC call alone? */
export function isGestureConsent(consent: unknown): boolean {
  return typeof consent === "object" && consent !== null && gestured.has(consent);
}

/** As assertOwnerConsent, and only from a gesture tap or the owner's own words in the chief's chat: never an RPC call alone. */
export function assertOwnerGesture(consent: unknown, subject: ConsentSubject): asserts consent is OwnerConsent {
  assertOwnerConsent(consent, subject);
  if (!isGestureConsent(consent) && (consent as OwnerConsent).channel !== "chief-chat") throw new Error(NEEDS_GESTURE);
}

/** What an ask's tap or Clear all says when no composer message proves it. */
export const NEEDS_GESTURE = "Tap it in Nora's chat in bb: a tap there is how Harbormaster knows it's you";

/**
 * The owner's own message in the chief's home chat, as src/team/chief-consent.ts
 * verified it from bb's records: the chat, bb's id for the message, the
 * message as it started the turn, and when they wrote it (ms).
 */
export interface OwnerMessage {
  readonly threadId: string;
  readonly messageId: string;
  readonly text: string;
  readonly at: number;
}

const heard = new WeakSet<object>();

/**
 * Register a message the chief-chat check verified (src/team/chief-consent.ts,
 * its only caller): frozen, so nothing can change it after the check.
 */
export function heardFromOwner(message: OwnerMessage): OwnerMessage {
  const frozen = Object.freeze({ threadId: message.threadId, messageId: message.messageId, text: message.text, at: message.at });
  heard.add(frozen);
  return frozen;
}

/** Was this exact message object registered by the chief-chat check? */
export function isHeardFromOwner(message: unknown): message is OwnerMessage {
  return typeof message === "object" && message !== null && heard.has(message);
}

/**
 * The owner's consent from their own words in the chief's chat, for exactly
 * this subject. Refuses anything but a registered message, so a copy, a
 * stored record or anything built from a tool's input can't make one.
 */
export function chiefConsent(message: OwnerMessage, subject: ConsentSubject): OwnerConsent {
  if (!isHeardFromOwner(message)) throw new Error("Only the owner's own words in the chief's chat can approve this");
  const record: OwnerConsent = {
    id: `oc_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    channel: "chief-chat",
    via: "team_owner_approve",
    subject: structuredClone(subject),
    at: new Date().toISOString(),
    words: { provenance: CHIEF_CHAT_PROVENANCE, threadId: message.threadId, messageId: message.messageId, quote: message.text.slice(0, 2000), writtenAt: new Date(message.at).toISOString() },
  };
  minted.add(record);
  return record;
}

/**
 * Accept a consent only as minted above, for exactly this subject. A copy, a
 * stored record, or anything built from a tool's input is refused.
 */
export function assertOwnerConsent(consent: unknown, subject: ConsentSubject): asserts consent is OwnerConsent {
  if (typeof consent !== "object" || consent === null || !minted.has(consent)) throw new Error(NOT_OWNER);
  const actual = (consent as OwnerConsent).subject;
  if (JSON.stringify(actual) !== JSON.stringify(subject)) throw new Error("This approval was for something else. Review it again");
}
