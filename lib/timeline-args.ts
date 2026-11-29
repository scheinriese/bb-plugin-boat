/**
 * Asks hosts on Plugin SDK 0.6.104 for full timeline rows. Later SDKs dropped
 * `summaryOnly` from `ThreadTimelineArgs` and strip unknown keys, so it is
 * spread in untyped: every SDK in the supported range accepts the call, and
 * the request is unchanged on the hosts that still read it.
 */
export const FULL_TIMELINE_ROWS: object = { summaryOnly: "false" };
