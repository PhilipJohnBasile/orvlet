// Per-action takeover and the replayable audit (specs/takeover-audit.md): the Host-side session
// that holds control (the agent's or the user's), applies every action decision to the audit and
// hands the runtime a gate the agent's browser and computer-use steps pass through. While the user
// holds control the gate refuses the agent's steps — it never runs them and never asks the user for
// the agent. There is no model port here: takeover changes who acts, never what is allowed.
import {
  applyTakeoverEvent,
  createTakeoverState,
  describeAuditEntry,
  buildTakeoverAuditFile,
  parseTakeoverAuditFile,
  type TakeoverAuditFile,
  type TakeoverState,
} from "@orvlet/shared/takeover-audit";
import { ServiceChannels } from "@orvlet/shared";
import { toDisposable, type Event } from "@orvlet/rpc";
import { createServiceDescriptor } from "../descriptors.js";
import { createServiceLogger } from "../logger/serviceLogger.js";

const log = createServiceLogger("takeover-audit");

/** The service descriptor the Local Host registers and the panel reads over the RPC channel. */
export const ITakeoverPanelService = createServiceDescriptor<ITakeoverPanelService>(
  ServiceChannels.Takeover,
);

export interface TakeoverStepRequest {
  tool: string;
  step?: number;
}

export type TakeoverStepVerdict =
  | { action: "proceed" }
  | { action: "held"; reason: string }
  | { action: "replayable"; reason: string };

/** One approval the Host is waiting on, kept so the audit records who answered it. */
export interface TakeoverPendingApproval {
  taskKey: string;
  requestId: string;
  tool: string;
  step: number;
  /** The options offered for the ask; a `deny` option is a denial, anything else an approval. */
  options?: ReadonlyArray<{ optionId: string; kind?: string }>;
}

/**
 * The durable side of the audit (specs/takeover-audit.md, "The replayable audit"): the ordered
 * decisions of each task survive a restart. Control itself is not restored — a restart leaves the
 * agent in control — only the recorded decisions are.
 */
export interface TakeoverAuditStorePort {
  load(taskKey: string): Promise<TakeoverAuditFile | undefined>;
  save(taskKey: string, file: TakeoverAuditFile): Promise<void>;
}

export interface ITakeoverService {
  /** Current control owner and the recorded audit, for the panel and the export. */
  state(taskKey: string): TakeoverState;
  /** Loads a task's persisted audit once; product callers await this before reading or gating. */
  ensureLoaded(taskKey: string): Promise<TakeoverState>;
  /** The user takes control at an approval point; the open approval stays pending for them. */
  takeControl(taskKey: string, request?: TakeoverStepRequest, note?: string): TakeoverState;
  /** The user hands control back; the agent resumes at the step it stopped on. */
  handBack(taskKey: string, note?: string): TakeoverState;
  /** Record the user's own decision at the open approval point (they hold control). */
  recordUserDecision(taskKey: string, decision: { kind: "approve" | "deny"; tool: string; step?: number; note?: string }): TakeoverState;
  /**
   * The gate an agent step passes through: "proceed" while the agent holds control, "held" while
   * the user does (the agent waits, nothing runs), "replayable" when the decision was already made
   * in the audit and can be replayed instead of asked again.
   */
  gateStep(taskKey: string, request: TakeoverStepRequest): TakeoverStepVerdict;
  /** Record that a recorded decision was replayed rather than asked again. */
  recordReplay(taskKey: string, request: TakeoverStepRequest, note?: string): TakeoverState;
  /** The exported audit file (ordered decisions only). */
  exportAudit(taskKey: string): TakeoverAuditFile;
  /** Human-readable audit lines, in recorded order. */
  describeAudit(taskKey: string): string[];
  /** The task's current action step; a browser/computer-use approval opens one. */
  beginStep(taskKey: string): number;
  currentStep(taskKey: string): number;
  /** The Host is asking the user about a browser/computer-use tool call. */
  noteApprovalRequest(taskKey: string, approval: TakeoverPendingApproval): void;
  /** The user answered an ask; its decision enters the audit. Returns the recorded decision. */
  resolveApproval(requestId: string, optionId: string): { taskKey: string; kind: "approve" | "deny"; tool: string; step: number } | undefined;
  /** The open approval a panel can show while the user holds control. */
  pendingApproval(taskKey: string): { requestId: string; tool: string; step: number } | undefined;
  /** Resolves when the user hands control back (or the wait times out). */
  waitForHandback(taskKey: string, options?: { timeoutMs?: number }): Promise<"handed-back" | "timeout">;
  /** Control changes, decisions and loaded audits; the panel subscribes to this. */
  onDidChange: Event<{ taskKey: string; state: TakeoverState }>;
  /** Waits for pending persistence writes (tests and shutdown). */
  flush(): Promise<void>;
}

/**
 * One session per task: the Host and the panel must build the same key. Session ids are unique
 * across workspaces, so the key uses only the session id; a workspace path that is spelled
 * differently by the renderer and the agent (symlinked temp folders) must not split one session.
 */
export function takeoverTaskKey(_workspaceKey: string, sessionId: string): string {
  return `task:${sessionId}`;
}

export { isTakeoverGatedTool } from "@orvlet/shared/takeover-audit";

/** What the panel shows at the browser pane's approval point. */
export interface TakeoverPanelState {
  owner: "agent" | "user";
  pendingStep?: { tool: string; step: number };
  /** Recorded audit lines, oldest first; who decided each one is in the line. */
  audit: string[];
  auditCount: number;
}

/** The panel's view of a takeover session; the Host implementation writes the audit file. */
export interface ITakeoverPanelService {
  getState(params: { taskKey: string }): Promise<TakeoverPanelState>;
  takeControl(params: { taskKey: string }): Promise<TakeoverPanelState>;
  handBack(params: { taskKey: string }): Promise<TakeoverPanelState>;
  /** Save the ordered audit under the workspace's `.orvlet/takeover-audits` folder. */
  saveAudit(params: {
    taskKey: string;
    workspacePath: string;
    taskId: string;
  }): Promise<{ path: string; entries: number }>;
  /** Open a saved audit for replay; a refused file carries the reason. */
  replayAudit(params: {
    workspacePath: string;
    taskId: string;
  }): Promise<{ ok: true; entries: string[] } | { ok: false; reason: string }>;
  onDidChange: Event<{ taskKey: string }>;
}

/** One takeover session per task key; the Host owns it and it keeps nothing else. */
export function createTakeoverService(options?: {
  now?: () => number;
  store?: TakeoverAuditStorePort;
}): ITakeoverService {
  const now = options?.now ?? Date.now;
  const store = options?.store;
  const sessions = new Map<string, TakeoverState>();
  const loaded = new Set<string>();
  const loads = new Map<string, Promise<TakeoverState>>();
  const steps = new Map<string, number>();
  const pending = new Map<string, TakeoverPendingApproval>();
  const handbackWaiters = new Map<string, Set<() => void>>();
  const listeners = new Set<(event: { taskKey: string; state: TakeoverState }) => void>();
  const writes = new Set<Promise<void>>();
  // One ordered save chain per task: takeControl/approve/handback can fire synchronously, and the
  // file store's temp file must never be reused by two writes at once.
  const saveChains = new Map<string, Promise<void>>();

  function session(taskKey: string): TakeoverState {
    let state = sessions.get(taskKey);
    if (!state) {
      state = createTakeoverState();
      sessions.set(taskKey, state);
    }
    return state;
  }

  function emit(taskKey: string): void {
    const state = session(taskKey);
    for (const listener of listeners) {
      try {
        listener({ taskKey, state });
      } catch (error) {
        log.warn("takeover.listener_failed", { taskKey, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  function persist(taskKey: string): void {
    if (!store) return;
    const file = buildTakeoverAuditFile(session(taskKey));
    const previous = saveChains.get(taskKey) ?? Promise.resolve();
    const write = previous
      .then(() => store.save(taskKey, file))
      .catch((error: unknown) =>
        log.warn("takeover.audit_save_failed", {
          taskKey,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
      .finally(() => {
        writes.delete(write);
        if (saveChains.get(taskKey) === write) saveChains.delete(taskKey);
      });
    saveChains.set(taskKey, write);
    writes.add(write);
  }

  function apply(taskKey: string, event: Parameters<typeof applyTakeoverEvent>[1]): TakeoverState {
    const next = applyTakeoverEvent(session(taskKey), event, now());
    sessions.set(taskKey, next);
    persist(taskKey);
    emit(taskKey);
    return next;
  }

  function ensureLoaded(taskKey: string): Promise<TakeoverState> {
    if (loaded.has(taskKey)) return Promise.resolve(session(taskKey));
    const inflight = loads.get(taskKey);
    if (inflight) return inflight;
    const load = (async () => {
      const current = session(taskKey);
      if (store && current.audit.length === 0) {
        try {
          const file = await store.load(taskKey);
          const parsed = file ? parseTakeoverAuditFile(JSON.stringify(file)) : undefined;
          if (parsed && typeof parsed !== "string" && parsed.entries.length > 0) {
            // Control is never restored: a restart leaves the agent in control, with the records.
            sessions.set(taskKey, { owner: "agent", audit: parsed.entries });
            emit(taskKey);
          }
        } catch (error: unknown) {
          log.warn("takeover.audit_load_failed", {
            taskKey,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      loaded.add(taskKey);
      loads.delete(taskKey);
      return session(taskKey);
    })();
    loads.set(taskKey, load);
    return load;
  }

  function noteHandback(taskKey: string): void {
    for (const resolve of [...(handbackWaiters.get(taskKey) ?? [])]) resolve();
    handbackWaiters.delete(taskKey);
  }

  return {
    state(taskKey) {
      return session(taskKey);
    },

    ensureLoaded,

    takeControl(taskKey, request, note) {
      // The panel takes control with no request; the open approval (when there is one) is kept
      // for the user to decide, so it becomes the pending step of the takeover.
      const open = request ? undefined : pending.get(taskKey);
      const effective = request ?? (open?.requestId ? { tool: open.tool, step: open.step } : undefined);
      const next = apply(taskKey, {
        type: "takeover",
        ...(effective?.step !== undefined ? { step: effective.step } : {}),
        ...(effective?.tool ? { tool: effective.tool } : {}),
        ...(note ? { note } : {}),
      });
      log.info("takeover.started", { taskKey, step: effective?.step });
      return next;
    },

    handBack(taskKey, note) {
      const next = apply(taskKey, { type: "handback", ...(note ? { note } : {}) });
      noteHandback(taskKey);
      log.info("takeover.handback", { taskKey });
      return next;
    },

    recordUserDecision(taskKey, decision) {
      return apply(taskKey, {
        type: decision.kind,
        tool: decision.tool,
        ...(decision.step !== undefined ? { step: decision.step } : {}),
        ...(decision.note ? { note: decision.note } : {}),
      });
    },

    gateStep(taskKey, request) {
      const state = session(taskKey);
      if (state.owner === "user") {
        return { action: "held", reason: `You have control. ${request.tool} waits until you hand control back.` };
      }
      // A decision already recorded for this step and tool can be replayed instead of asked again;
      // the approval surface offers it as a choice, it never applies it silently.
      const recorded = [...state.audit].reverse().find(
        (entry) => (entry.kind === "approve" || entry.kind === "deny") && entry.tool === request.tool && entry.step === request.step,
      );
      if (recorded) {
        return {
          action: "replayable",
          reason: `${recorded.kind === "approve" ? "Approved" : "Denied"} before (${describeAuditEntry(recorded)}). Replay that decision or ask again.`,
        };
      }
      return { action: "proceed" };
    },

    recordReplay(taskKey, request, note) {
      return apply(taskKey, {
        type: "replay",
        tool: request.tool,
        ...(request.step !== undefined ? { step: request.step } : {}),
        ...(note ? { note } : {}),
      });
    },

    exportAudit(taskKey) {
      return buildTakeoverAuditFile(session(taskKey));
    },

    describeAudit(taskKey) {
      return session(taskKey).audit.map(describeAuditEntry);
    },

    beginStep(taskKey) {
      const step = (steps.get(taskKey) ?? 0) + 1;
      steps.set(taskKey, step);
      emit(taskKey);
      return step;
    },

    currentStep(taskKey) {
      return steps.get(taskKey) ?? 0;
    },

    noteApprovalRequest(taskKey, approval) {
      steps.set(taskKey, Math.max(steps.get(taskKey) ?? 0, approval.step));
      pending.set(taskKey, approval);
      pending.set(`request:${approval.requestId}`, approval);
      const state = session(taskKey);
      if (state.owner === "user") {
        // The approval arrived while the user holds control: it is theirs to decide.
        sessions.set(taskKey, { ...state, pendingStep: { tool: approval.tool, step: approval.step } });
      }
      emit(taskKey);
    },

    resolveApproval(requestId, optionId) {
      const approval = pending.get(`request:${requestId}`);
      if (!approval) return undefined;
      pending.delete(`request:${requestId}`);
      const option = approval.options?.find((candidate) => candidate.optionId === optionId);
      const kind = option?.kind === "deny" ? "deny" : "approve";
      const taskOpen = pending.get(approval.taskKey);
      if (taskOpen?.requestId === requestId) {
        pending.set(approval.taskKey, { ...taskOpen, requestId: "" });
      }
      const state = session(approval.taskKey);
      if (state.pendingStep?.tool === approval.tool && state.pendingStep.step === approval.step) {
        sessions.set(approval.taskKey, { ...state, pendingStep: undefined });
      }
      // The decision is recorded with whoever held control when it was made.
      apply(approval.taskKey, { type: kind, tool: approval.tool, step: approval.step });
      return { taskKey: approval.taskKey, kind, tool: approval.tool, step: approval.step };
    },

    pendingApproval(taskKey) {
      const approval = pending.get(taskKey);
      return approval && approval.requestId ? { requestId: approval.requestId, tool: approval.tool, step: approval.step } : undefined;
    },

    waitForHandback(taskKey, waitOptions) {
      const timeoutMs = waitOptions?.timeoutMs ?? 30 * 60_000;
      if (session(taskKey).owner === "agent") return Promise.resolve("handed-back");
      return new Promise((resolve) => {
        const waiters = handbackWaiters.get(taskKey) ?? new Set<() => void>();
        let settled = false;
        const finish = (result: "handed-back" | "timeout") => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          waiters.delete(done);
          resolve(result);
        };
        const done = () => finish("handed-back");
        const timer = setTimeout(() => finish("timeout"), timeoutMs);
        timer.unref?.();
        waiters.add(done);
        handbackWaiters.set(taskKey, waiters);
      });
    },

    onDidChange(listener) {
      listeners.add(listener);
      return toDisposable(() => {
        listeners.delete(listener);
      });
    },

    async flush() {
      // A save can add itself while the awaited set drains; keep waiting until none remain.
      while (writes.size > 0) await Promise.all([...writes]);
    },
  };
}
