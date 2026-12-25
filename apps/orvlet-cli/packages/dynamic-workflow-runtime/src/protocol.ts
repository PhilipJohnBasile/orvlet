/**
 * NDJSON line protocol (the transport code for Boundary A).
 *
 * For passing JSON across stdio between the sandbox process and the parent process harness, this module is **the only source of truth**,
 * describing the type and fields of each message; the subprocess source code (the string inserted in child-source.ts) mirrors these
 * forms by hand—it cannot import this module (it is inlined via `toString()` into the running file), so the two places must be changed together.
 * Importing these types ensures the bridge code is strictly typed.
 *
 * Agreed directions:
 *   child → parent: create-actor (fire-and-forget) / request (ask/world-read/publish-artifact, reply expected) /
 *   event (log, report, declare-artifact) / complete
 *   parent → child: response (replies to a request, and carries the latest budget snapshot)
 *
 * Why create-actor does not go through request/response: Boundary A requires `createActor` to **synchronously** return a handle. The subprocess cannot wait for the sync round-trip; it synchronously creates one
 * child-local handle (`local#N`) and immediately forgets it with a create-actor; the parent process processes stdio in FIFO order.
 * Any ask that references the handle completes the local→engine ActorId before the parent process's create-actor handling, which is purely synchronous.
 */

import type { ArtifactContentOp, ArtifactPresetOp, WorldReadOp } from "@orvlet/dynamic-workflow";

// ————————————————————————————————————————————————————————————————
// Structured errors for the line protocol
// ————————————————————————————————————————————————————————————————

/**
 * Cross-boundary error format. Ask rejections (`WorkflowError`) cross this boundary; the subprocess rebuilds from them a sandbox-side
 * `Error` with `code`/`violations`/`finalText`, so the script's try/catch can handle it structurally.
 * Model-side errors no longer cross the boundary: they are either internal to the runtime and tests,
 * or they stop the whole run, and the script never sees them.
 */
export interface WireError {
  name: string;
  message: string;
  code?: string;
  violations?: unknown[];
  finalText?: string;
  stack?: string;
}

// ————————————————————————————————————————————————————————————————
// child → parent
// ————————————————————————————————————————————————————————————————

/** Synchronous create-actor: fire-and-forget; parent process FIFO processing establishes the local→ActorId mapping before any subsequent ask. */
export interface CreateActorMessage {
  kind: "create-actor";
  localId: string;
  siteId: string;
  name?: string;
  persona?: unknown;
}

/**
 * Requests that need a host reply: ask, world-read, or **publish-artifact**.
 *
 * The two members of publish-artifact are split here: content members (`file`/`markdown`) have
 * effects and the script awaits them so it can catch rejections, so they go through request/response; pre-placed members are declarations, return
 * void, and go through the event channel below.
 */
export interface RequestMessage {
  kind: "request";
  id: string;
  type: "ask" | "world-read" | "publish-artifact";
  siteId: string;
  /** Exclusive to ask: child-local actor handle. */
  actor?: string;
  /** ask Exclusive: the instructions have been written. */
  instructions?: string;
  /** world-read Exclusive: op (per the world-read registration document, the original text does not modify this file). */
  op?: WorldReadOp;
  /**
   * publish-artifact Exclusive: content member op. **`op` is intentionally split into two fields** rather than expanding `op`.
   * The combination of the two vocabularies: what the parent process obtains after expanding and splitting is a value that must be narrowed once more, and the basis for narrowing is a value
   * of only `type`—that is exactly what the two fields express to each other: two records, two fields, no one has to guess.
   */
  artifactOp?: ArtifactContentOp;
  /**
   * world-read Exclusive: **parameter location**. lowering the scripts of scripts, the scripts of scripts, the scripts of scripts, the
   * number and test driver.
   * A single `arg?: string` cannot carry too much or cover an op (`files.grep(pattern, glob?)`, `git.status()`).
   */
  args?: unknown[];
}

/**
 * One-way events, distinguished by `type`. None of the three requires a response, but **their durability differs**: `log` losing only a line
 * is inconsequential; `report` losing means losing a discovery (the parent process will record it in its journal). The event channel FIFO order makes
 * `report` is ordered—the parent process journal comes in that order.
 *
 * `declare-artifact` and `report` are on this trail, and **must** one of them be labeled `report`—only
 * its pre-declaration is legal only after the parent process has arrived (otherwise the engine fails the whole run with `ArtifactUndeclared`).
 * In the script it is declared first and `report` after, and the same FIFO ensures the parent process also sees them in this order.
 * A request requiring a response does not improve this; it only makes a synchronous facade member returning void wait one more time.
 */
export type EventMessage =
  | LogEventMessage
  | ReportEventMessage
  | DeclareArtifactEventMessage
  | PhaseEnteredEventMessage;

/**
 * The control flow passed one `phase("…")` Walking Event Channel: Screenshots Never await It; no site, no fall journal, The father’s process only allowed the engine to send one
 * `phase-entered`. Arriving in order — "advanced B sending again B in ask" it is the basis of the time line lighting.
 */
export interface PhaseEnteredEventMessage {
  kind: "event";
  type: "phase-entered";
  /** The original word of the author, lowering It has been empty on both sides. */
  name: string;
}

/** Progress News: No Places, No Fall journal. */
export interface LogEventMessage {
  kind: "event";
  type: "log";
  message: string;
}

/**
 * An intermediate result. Take the event channel instead of request/response, The script is never await It; but with `log` The different,
 * The Father’s Process `siteId` × ordinal Put it into a line `dwf_node`.
 */
export interface ReportEventMessage {
  kind: "event";
  type: "report";
  siteId: string;
  item: unknown;
  /**
   * The product label (`report(item, "perf")`): This one item What kind of product is not available? no label
   * (JSON.stringify sets undefined The whole key is lost, so on the line is"No key").
   */
  artifactId?: string;
}

/**
 * once**Declaration of Pre-Product**(`artifact.chart` Go through the event, not through the event request/response, because
 * facade members are synchronized back void — the script never await the father’s process `siteId` × ordinal falling one line
 * `dwf_node`(Except for repeated statements), so the order of arrival of this message is equally heavy (see {@link EventMessage}).
 */
export interface DeclareArtifactEventMessage {
  kind: "event";
  type: "declare-artifact";
  siteId: string;
  op: ArtifactPresetOp;
  /** The position of the group (`[id, spec]`), lowering The packaging is the same, the level is the same. */
  args: unknown[];
}

/** Screenshot Execution End: Top artifact Or to go wrong. */
export interface CompleteMessage {
  kind: "complete";
  ok: boolean;
  value?: unknown;
  error?: WireError;
}

/** child → parent All of the news. */
export type ChildMessage = CreateActorMessage | RequestMessage | EventMessage | CompleteMessage;

// ————————————————————————————————————————————————————————————————
// parent → child
// ————————————————————————————————————————————————————————————————

/** for one time request The response. */
export interface ResponseMessage {
  kind: "response";
  id: string;
  ok: boolean;
  value?: unknown;
  error?: WireError;
}

/** parent → child All of the news. */
export type ParentMessage = ResponseMessage;

/**
 * The beginning of the child process payload. as JSON The file is included in the input file ( child-source.ts of `renderChildEntry`),
 * No more argv / base64: Windows Command to limit 32,767 The characters.
 */
export interface ChildPayload {
  /** lowered The script async Function body (free identifier only) `__host`). */
  lowered: string;
  /**
   * This time run Injection into the sandbox**Colded**of `args` The whole ( lowering Put in the script `args` read
   * Rewrite to `__host.args`).
   *
   * only when spawn time crossed the border once, and then no longer updated — really in run the whole life cycle is constant. absence interpreted as
   * `{}`: The Union run with the old journal
   * Go this way, in the script `args.x` So it’s always a legitimate attribute reading, not a collapse.
   */
  args?: Record<string, unknown>;
  /**
   * The limit ( MB).**only when argsPrefix (SEA from re-exec)The path is effective**: This road cannot be passed
   * `--max-old-space-size`, The entrance document is `execArgv` I can’t see the flag `v8.setFlagsFromString`
   * best-effort. Lack of path to the real Node The flag enters into force, and the entrance file sees the flag and cuts through this field.
   * The effect is not guaranteed ( V8 The flagmark that has already been consumed in the start-up period may not be taken into account), noted as SEA The limitation.
   */
  maxOldSpaceSizeMb?: number;
}
