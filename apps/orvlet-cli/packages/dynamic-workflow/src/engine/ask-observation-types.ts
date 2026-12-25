/**
 * The **observed** counts ({@link AskStats}) and progress ({@link AskProgress}) of one driver-to-one-ask —
 * the two halves of the same report: one half is the tally, the other is "is it still moving?"
 *
 * Split out of types.ts for the same reason as imported-cache-types.ts: the contract reached oxlint's max-lines
 * limit. The public API stays the same: every name exported here is still imported via `./types.js`.
 */

/** Statistics the driver uses for each completed ask. */
export interface AskStats {
  tokens: number;
  toolCalls: number;
  turns: number;
  /**
   * Calls that **observe or move the outside world**: read files, run commands, access the network.
   * It does not include protocol tools that only return a result or problem to the engine (`submit_result`, `escalate`); for an ask with a single typed answer
   * this is 0 here — so such an ask is **pure**: it depends only on the instructions and the transfer prefix, and the imported cache can still be settled from the cache after closure.
   * The old journal did not have this key; everything was treated as "touched" (conservative).
   */
  worldToolCalls?: number;
}

/**
 * Character limit (240) for `node-queued` on `instructionsHead`. Enough to explain one ask in a word or two,
 * without copying the instructions into the event table — the full instructions are in `dwf_node.input_json`.
 */
export const INSTRUCTIONS_HEAD_MAX_CHARS = 240;

/** The character limit for `lastTool.name` in `node-progress` (64): the tool name, not the description. */
export const LAST_TOOL_NAME_MAX_CHARS = 64;

/**
 * Character limit for `lastTool.target` in `node-progress` (120): a human-facing hint (document path) /
 * not the entry itself — the entry can be placed on anything; this event will be read by the main agent, GUI, and rendering.
 */
export const LAST_TOOL_TARGET_MAX_CHARS = 120;

/**
 * Recently observed tool calls ({@link AskProgress} of `lastTool`).
 * `target` is the **hint** shown to people, not the entry: for file-like tools it is the path, for Bash, the head of the command, absent when unrecognized.
 */
export interface AskLastTool {
  /** The tool name, ≤ {@link LAST_TOOL_NAME_MAX_CHARS}. */
  name: string;
  /** The short goal, ≤ {@link LAST_TOOL_TARGET_MAX_CHARS}; it must not be absent from judgment (not a synthesized placeholder string). */
  target?: string;
}

/**
 * Progress of a single ask at **the moment of turn analysis**.
 * Along with {@link AskStats}, it is one of two halves driven by the same time source: stats tracks accounting (tokens), progress answers "Is it still moving?"
 */
export interface AskProgress {
  /** The number of turns this ask has been analyzed, starting from 1 (nudge round count; repair is not counted — they do not end a turn). */
  turn: number;
  /** The number of tools this ask called, using the same counter as {@link AskStats.toolCalls}. */
  toolCalls: number;
  lastTool?: AskLastTool;
}
