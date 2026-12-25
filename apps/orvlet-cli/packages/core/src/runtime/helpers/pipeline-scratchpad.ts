import type { SessionStorePort } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { createPipelineScratchpadStore, type PipelineScratchpadStore } from "../../subagent/pipeline-scratchpad-v153-row-1166.js";
import { createPipelineScratchpadToolEntries } from "../../tool/handlers/pipeline-scratchpad-v153-row-1166.js";
import type { ToolEntry } from "../../tool/types.js";
import type { PipelineScratchpadCheckpoint } from "../../subagent/pipeline-scratchpad-checkpoint.js";

interface Owner { runtime: WeakRef<AgentRuntimeInternal>; store: PipelineScratchpadStore; }
interface Binding { maintenance: () => PipelineScratchpadStore; captureCheckpoint: () => Promise<PipelineScratchpadCheckpoint>; runtime: WeakRef<AgentRuntimeInternal>; owner: Owner; generation: number; parentSessionId?: string; parent?: Binding; }
// Routing capabilities only. Session entries remain the sole scratchpad state.
const owners = new WeakMap<SessionStorePort, Map<string, Binding>>();
const children = new Set(["subagent_child", "workflow_child", "nested_workflow_child"]);

export function createRuntimePipelineScratchpadTools(runtime: AgentRuntimeInternal): ToolEntry[] {
  const database = runtime.sessionStore;
  if (!database || runtime.config.ephemeral || !database.sessionEntries || !database.saveSessionEntry) return [];
  let bindings = owners.get(database);
  if (!bindings) { bindings = new Map(); owners.set(database, bindings); }
  for (const [id, candidate] of bindings) if (!candidate.owner.runtime.deref()) bindings.delete(id);
  const child = children.has(runtime.config.taskType ?? "interactive");
  const parentSessionId = child ? String(runtime.config.parentSessionId ?? "") : undefined;
  const parent = parentSessionId ? bindings.get(parentSessionId) : undefined;
  if (child && !parent) return [];
  const store = child ? parent?.owner.store : createPipelineScratchpadStore(database, runtime.sessionId);
  if (!store) return [];
  const owner = parent?.owner ?? { runtime: new WeakRef(runtime), store };
  const root = owner.runtime.deref();
  if (!root || root.shuttingDown || (child && parent!.parentSessionId && parent!.generation !== root.branchGeneration)) return [];
  const binding: Binding = { maintenance: () => admitted(false, undefined, false), captureCheckpoint: () => admitted(false, undefined, false).checkpointAt({ time: Infinity }), runtime: new WeakRef(runtime), owner, generation: root.branchGeneration, ...(parentSessionId ? { parentSessionId, parent } : {}) };
  bindings.set(String(runtime.sessionId), binding);
  const writer = `${child ? runtime.config.taskType : "main"}:${String(runtime.sessionId)}`;

  function ancestry(): Binding[] {
    const chain: Binding[] = [];
    let current: Binding | undefined = binding;
    while (current) {
      if (chain.includes(current)) throw new Error("The pipeline scratchpad ancestry is invalid.");
      chain.push(current);
      current = current.parent;
    }
    return chain;
  }

  function assertCurrent(): AgentRuntimeInternal {
    const currentRoot = owner.runtime.deref();
    if (!currentRoot || currentRoot.shuttingDown || bindings!.get(String(currentRoot.sessionId))?.owner !== owner) {
      throw new Error("This pipeline scratchpad owner is no longer current.");
    }
    for (const member of ancestry()) {
      const participant = member.runtime.deref();
      if (!participant || participant.shuttingDown || member.owner !== owner ||
        bindings!.get(String(participant.sessionId)) !== member ||
        (member.parentSessionId && (currentRoot.branchGeneration !== member.generation ||
          bindings!.get(member.parentSessionId) !== member.parent))) {
        throw new Error("This pipeline scratchpad owner or conversation branch is no longer current.");
      }
    }
    return currentRoot;
  }

  async function guard(write = false, checkPolicy = true): Promise<void> {
    assertCurrent();
    for (const member of ancestry()) {
      const participant = member.runtime.deref()!;
      const session = await database!.getSession(participant.sessionId);
      assertCurrent();
      if (!session || session.id !== participant.sessionId ||
        (member.parentSessionId && (String(session.parentID ?? "") !== member.parentSessionId || !children.has(session.taskType)))) {
        throw new Error("This session does not belong to the current pipeline scratchpad.");
      }
    }
    if (checkPolicy) assertPolicy(write);
  }
  function assertPolicy(write: boolean): void {
    const name = write ? "ScratchpadWrite" : "ScratchpadRead";
    for (const member of ancestry()) {
      const participant = member.runtime.deref()!;
      if (participant.config.toolDisallowlist?.includes(name) ||
        (participant.config.toolAllowlist && !participant.config.toolAllowlist.includes(name)) ||
        (write && participant.config.agentProfile?.readOnly)) {
        throw new Error("The pipeline owner does not allow this scratchpad operation.");
      }
    }
  }
  function admitted(write = false, abortSignal?: AbortSignal, checkPolicy = true): PipelineScratchpadStore {
    const generation = assertCurrent().branchGeneration;
    const check = (): void => {
      const current = assertCurrent();
      if (current.branchGeneration !== generation) throw new Error("This scratchpad operation belongs to an earlier conversation branch.");
      if (checkPolicy) assertPolicy(write);
    };
    return createPipelineScratchpadStore(database, root!.sessionId, {
      beforeOperation: async () => { check(); await guard(write, checkPolicy); check(); },
      assertCurrent: check,
      abortSignal,
    })!;
  }
  const route = (abortSignal?: AbortSignal): PipelineScratchpadStore => ({
    withAbortSignal: route,
    withCheckpointTransition: () => { throw new Error("Scratchpad branch transitions require the runtime root."); },
    withForkCheckpoints: () => { throw new Error("Scratchpad fork transitions require the runtime root."); },
    read: (key) => admitted(false, abortSignal).read(key),
    list: () => admitted(false, abortSignal).list(),
    write: (input) => admitted(true, abortSignal).write({ ...input, writer }),
    delete: (key) => admitted(true, abortSignal).delete(key),
    snapshotAt: (boundary) => admitted(false, abortSignal).snapshotAt(boundary),
    checkpointAt: (boundary) => admitted(false, abortSignal).checkpointAt(boundary),
    restoreAt: (boundary) => { if (child) throw new Error("Only the pipeline root may restore a checkpoint."); return admitted(true, abortSignal).restoreAt(boundary); },
    restoreCheckpoint: (checkpoint) => { if (child) throw new Error("Only the pipeline root may restore a checkpoint."); return admitted(true, abortSignal).restoreCheckpoint(checkpoint); },
    restoreSnapshot: (snapshot) => { if (child) throw new Error("Only the pipeline root may restore a checkpoint."); return admitted(true, abortSignal).restoreSnapshot(snapshot); },
    forkEntry: (input) => admitted(false, abortSignal).forkEntry(input),
  });
  return createPipelineScratchpadToolEntries(route(), writer, { includeRestore: !child }).filter((entry) =>
    !(runtime.config.toolset === "explore" && !entry.metadata.readOnly));
}

/** Internal completed-turn maintenance read; it neither exposes tools nor creates another owner. */
export async function captureRuntimePipelineScratchpadBoundary(runtime: AgentRuntimeInternal) {
  if (!runtime.sessionStore || runtime.config.ephemeral || children.has(runtime.config.taskType ?? "interactive")) return undefined;
  const binding = owners.get(runtime.sessionStore)?.get(String(runtime.sessionId));
  if (!binding) return undefined; // Legacy partial adapters have no durable scratchpad owner.
  if (binding.runtime.deref() !== runtime || binding.owner.runtime.deref() !== runtime) {
    throw new Error("The completed turn no longer owns its pipeline scratchpad.");
  }
  return binding.captureCheckpoint();
}

/** Internal maintenance capability; Host admission remains the caller's responsibility. */
export function runtimeScratchpadMaintenance(runtime: AgentRuntimeInternal): PipelineScratchpadStore | undefined {
  if (!runtime.sessionStore || runtime.config?.ephemeral) return undefined;
  if (children.has(runtime.config?.taskType ?? "interactive")) throw new Error("Only the pipeline root may change conversation checkpoints.");
  const binding = owners.get(runtime.sessionStore)?.get(String(runtime.sessionId));
  if (!binding) return undefined;
  if (binding.runtime.deref() !== runtime || binding.owner.runtime.deref() !== runtime) throw new Error("The conversation no longer owns its pipeline scratchpad.");
  return binding.maintenance();
}
