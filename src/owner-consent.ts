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
import { randomUUID } from "node:crypto";
import type { BbPluginApi, ExperimentalPluginRpcHandlersWithContext, PluginRpcContract } from "@get-bb/plugin-sdk";
import { CHIEF_CHAT_PROVENANCE, type ConsentSubject, type OwnerConsent } from "../contract-consent.ts";

export const NOT_OWNER = "Only the owner's tap in bb can approve this";

const minted = new WeakSet<object>();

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
  return {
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
}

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
