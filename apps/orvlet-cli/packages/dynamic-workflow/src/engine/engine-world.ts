/**
 * engine.ts hits the oxlint max-lines limit (400) and moves the world nodes (world-read / world-run)
 * access routes and amended-resume cache-gate close / restore link into this file; the public side is still exported from engine.ts.
 *
 * The free function {@link EngineState} reads engine state; WorkflowEngine.worldRead is only a promise,
 * triggered by the moderators SchedulerHost and called in the branch that restores the engine structure's resume function.
 */

import { canonicalJson, inputHash } from "./hash.js";
import { heldResolution } from "./replay-order.js";
import { boundWorldReadInput } from "./world-read-input.js";
import { hashMismatch } from "./scheduler.js";
import type { EngineState } from "./engine-state.js";
import type {
  InstanceRef,
  JournalStorePort,
  NodeKind,
  WorkflowErrorJson,
  WorldReadInput,
  WorldReadOp,
} from "./types.js";
import { refToString, WorkflowError } from "./types.js";

export function readWorld(
  state: EngineState,
  siteId: string,
  op: WorldReadOp,
  args: unknown[],
): Promise<unknown> {
  if (state.isRunSettled()) return Promise.reject(state.runError());
  const ordinal = state.nextOrdinal(siteId);
  const instance: InstanceRef = { siteId, ordinal };
  // inputHash covers `{op, args}` (not a single `{op, arg}`). This is **intentionally changing shape**:
  // Previous journal (and any world-read written earlier): each world-read will run with a mismatched inputHash.
  // InputHashMismatch failure is acceptable — v1 of resume would require the script text to be byte-for-byte identical
  // (script_hash): if the facade surface is older than the world-read surface, the script is not the resume script.
  // It was written here because the failure point was resume, far from this line.
  const hash = inputHash({ op, args });
  // There are boundaries `{op, args}` and hash; the same entry is written,
  // and in the upsert calculation I passed it through — putNode is a full replacement, so NULLs are lost and removed.
  const input = boundWorldReadInput(op, args);

  const recorded = state.journal.getNode(state.runId, siteId, ordinal);
  if (recorded !== undefined) {
    if (recorded.inputHash !== hash) {
      const err = hashMismatch(instance, recorded.inputHash, hash);
      state.failRun(err);
      return Promise.reject(err);
    }
    // The shortcut to the end (journal world-read resume is immune to run and resume changes between disks).
    // Released through the replay settle order: a world read in a fan-out branch is also something
    // another continuation waits for, and admission order would shift the ordinals after the join.
    if (recorded.status === "completed") {
      return heldResolution(state.holdForReplay, instance, () => {
        state.record({ type: "node-settled", instance, outcome: "ok", cached: true });
        return recorded.result;
      });
    }
    if (recorded.status === "failed") {
      return heldResolution(state.holdForReplay, instance, () => {
        state.record({
          type: "node-settled",
          instance,
          outcome: "failed",
          cached: true,
          error: recorded.error,
        });
        throw WorkflowError.fromJSON(recorded.error!);
      });
    }
    // status === "running": collapsed during execution; fall back to live execution again.
  }

  // op "run" is the effect, not one of the journal reads (world-run): the mechanism is co-structured; the audit honestly preserves world-read.
  const kind: NodeKind = op === "run" ? "world-run" : "world-read";

  // amend-resume: if this run's journal is missing, it is time to enter the cache; journal replay always takes priority —
  // After a modified run collapses, it cannot resume or be re-established (nor rebuilt).
  // The outcome is to write a line in the same form as settleWorldRead: completed Recorded + the emitted node-settled(cached),
  // **Do not change the driver**: world-run effects are never restored.
  // Cache is closed and no longer query tables (not advance tracks): the command text has not changed, but the world it read may have been made by some live The Child Agent
  // to rewrite.
  const imported = state.importClosed() ? undefined : state.importedWorld.take(hash);
  if (imported !== undefined) {
    state.journal.putNode({
      runId: state.runId,
      siteId,
      ordinal,
      kind,
      inputHash: hash,
      input,
      status: "completed",
      result: imported.result,
    });
    state.record({ type: "node-settled", instance, outcome: "ok", cached: true });
    return Promise.resolve(imported.result);
  }

  // live world-read: not suffered actor FIFO / The limitation of limitation ( harness IO).
  if (state.isRunSettled()) return Promise.reject(state.runError());
  // live of world.run It’s a writing (effect, not reading): once it’s implemented, workspace is different from the one left behind, so in
  // The ship **beforehand** enter the cache — the sub-agent rewrite the same rule, the same moment (pre-hand). world-read not related to:
  // Reading does not change the world.
  if (kind === "world-run") closeImportCache(state, instance, "world-run");
  // Access is down running: Falling in the World in Execution Reading resume can be re-implemented according to this.
  state.journal.putNode({
    runId: state.runId,
    siteId,
    ordinal,
    kind,
    inputHash: hash,
    input,
    status: "running",
  });
  state.record({ type: "node-queued", instance, kind });
  state.record({ type: "node-dispatched", instance });
  return state.driver.executeWorldRead(op, args).then(
    (value) =>
      settleWorldRead(state, instance, kind, hash, input, { status: "completed", result: value }),
    (cause: unknown) => {
      const err =
        cause instanceof WorkflowError
          ? cause
          : new WorkflowError("DriverError", `World read failed: ${op} ${canonicalJson(args)}.`, {
              cause,
            });
      return settleWorldRead(state, instance, kind, hash, input, {
        status: "failed",
        error: err.toJSON(),
      });
    },
  );
}

function settleWorldRead(
  state: EngineState,
  instance: InstanceRef,
  // putNode is upsert (The whole replacement, settle If you write death world-read It will be accessed world-run
  // Silent to return — kind it must be the same source with access.
  kind: NodeKind,
  hash: string,
  // The same reason: the limit-written entry under access must be returned with the entire replacement of the settlement.
  input: WorldReadInput,
  outcome:
    | { status: "completed"; result: unknown }
    | { status: "failed"; error: WorkflowErrorJson },
): unknown {
  if (state.isRunSettled()) throw state.runError();
  state.journal.putNode({
    runId: state.runId,
    siteId: instance.siteId,
    ordinal: instance.ordinal,
    kind,
    inputHash: hash,
    input,
    status: outcome.status,
    ...(outcome.status === "completed" ? { result: outcome.result } : { error: outcome.error }),
  });
  if (outcome.status === "completed") {
    state.record({ type: "node-settled", instance, outcome: "ok" });
    return outcome.result;
  }
  state.record({ type: "node-settled", instance, outcome: "failed", error: outcome.error });
  throw WorkflowError.fromJSON(outcome.error);
}

/**
 * Close import cache (idempotent). Both trigger points**Before the first writing**:
 * driver Reporting one live The sub-agent will be implementing the rewrite tool (`mutating-tool`), or one `world.run` to live Execution
 * (`world-run`). This time it was modified run time hair `import-cache-closed` event — it is resume time to recover
 * "The only source of fact that the door has been closed; not modified run No tables can be closed, the logo is harmful but does not occur.
 */
export function closeImportCache(
  state: EngineState,
  instance: InstanceRef,
  cause: "mutating-tool" | "world-run",
  actorName?: string,
): void {
  if (state.importClosed()) return;
  state.closeImport();
  if (state.importedCache === undefined) return;
  state.record({
    type: "import-cache-closed",
    instance,
    cause,
    ...(actorName === undefined || actorName === "" ? {} : { actorName }),
  });
}

/**
 * resume The time of re-establishment of the sentence and the live of ask Examples of collection.
 *
 * The source is Ben run Their own events: live Node when accessing `node-queued`(ask The Belt actor ref), cache
 * The fate is only `node-settled cached:true`, “What” ask had live"Is the door closed or closed?
 * `import-cache-closed` decision of the event — ask to turn live it no longer means closing the door (it may not touch any file), only
 * It is only written, and only this event is recorded schema and change.
 */
export function recoverImportClosure(
  journal: JournalStorePort,
  runId: string,
): { live: ReadonlySet<string>; closed: boolean } {
  const live = new Set<string>();
  let closed = false;
  for (const { event } of journal.listEvents(runId)) {
    if (event.type === "import-cache-closed") closed = true;
    if (event.type !== "node-queued" || event.kind !== "ask") continue;
    live.add(refToString(event.instance));
  }
  return { live, closed };
}
