// ============================================================
// amend-resume: imported cache
// ============================================================
// Moved here from engine/types.ts to satisfy the oxlint max-lines limit: pure data structures the run service reads up front
// Journal: built by the engine, only read by the engine.

import type { AskStats, NodeKind, PersonaSpec } from "./types.js";

/**
 * An importable, already-completed actor: the run resolves the actor name up front for its second `actorSeq`.
 * The number comes after actorSeq (see {@link ImportedActorCandidate.entries}), so there is no seq.
 */
export interface ImportedAskEntry {
  /** The inputHash recorded up front (the operation's hash and this request's hash are compared for consistency). */
  inputHash: string;
  result: unknown;
  stats?: AskStats;
  /**
   * Messages to request from the session after settlement ({@link NodeRecord.messageBoundary}). **Required**:
   * the run service's "No" marker rejects them entirely up front, guaranteeing every guided item has a boundary, so the engine, on this side,
   * has no missing branch — seed cutting without boundaries does not matter.
   */
  messageBoundary: number;
}

/**
 * The actor name resolved up front by the run. It can be built from the journal the run service recorded up front (purely fixed, rebuildable)
 */
export interface ImportedActorCandidate {
  /** Normalization of the run record written up front — compared against the operation-time createActor (inconsistent means the candidate is discarded). */
  persona: PersonaSpec;
  /** The longest completed request prefix, indexed by actorSeq 0..n-1. */
  entries: ImportedAskEntry[];
  /**
   * Source session id of the transfer resolved via the `resumed_from` chain. The service guarantees it is present — no ancestor
   * on the chain holds this actor; the session's candidate service drops it (down to a brand-new actor), so it is not optional.
   */
  transcriptSourceSessionId: string;
  /**
   * Pins for models resolved up front, carried by the seed driver. **Only transmitted when it is actually imported**: if no
   * actor is dead, a new analysis has no pin (see scheduler's ensureSession).
   */
  resolvedModel?: string;
}

/** Nodes importable into a world ( world-read / world-run), matched by content + appearance. */
export interface ImportedWorldEntry {
  inputHash: string;
  kind: NodeKind;
  result: unknown;
}

/**
 * Import cache injected into the engine (an acceleration structure for amend-resume). **Pure data**: the engine stays zero-I/O; this table is
 * built by the run service from the journal it reads up front.
 * It is not the source of truth — the source of truth is always dwf_node, rebuilt from `resumed_from` if lost.
 */
export interface ImportedRunCache {
  /** Key to = valid actor The name (the only and non-free ones in the front drive). */
  actors: ReadonlyMap<string, ImportedActorCandidate>;
  /**
   * Key to = `inputHash({op, args})`; Value = the front drive listNodes enter the ordered group — the same
   * `{op,args}` The n The next appearance n The record, the team list is the next fate.
   */
  world: ReadonlyMap<string, ImportedWorldEntry[]>;
}
