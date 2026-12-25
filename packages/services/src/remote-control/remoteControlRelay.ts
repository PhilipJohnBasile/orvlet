/* eslint-disable max-lines -- the relay keeps the per-window projections, pending actions, starts, artifacts and provider limits of one listener together. */
// What Main holds for remote control (specs/remote-control.md, "Ownership"): the latest task list
// and task projections each window reported, the tasks devices are reading, and actions waiting
// for a window's answer. Main only relays: every projection comes from a window's renderer and
// every action is decided and sent by that renderer. Electron-free.
import { randomUUID } from "node:crypto";
import type {
  RemoteArtifactScope,
  RemoteControlArtifactRequest,
  RemoteControlArtifactResult,
  RemoteControlAction,
  RemoteControlActionOutcome,
  RemoteControlActionRequest,
  RemoteControlActionResult,
  RemoteControlStart,
  RemoteControlStartOutcome,
  RemoteControlStartResult,
  RemoteControlTaskDetailReport,
  RemoteControlWindowState,
  RemoteStartModel,
  RemoteProviderLimit,
  RemoteStartTarget,
  RemoteTaskSummary,
} from "@orvlet/shared";
import { sameRemoteStartTarget } from "@orvlet/shared";
import type { PeerReadOnlyThreadSummary } from "@orvlet/shared/peer-environments";
import { projectPeerReadOnlyThreads } from "./peerReadOnlyThreads.js";
import type { RemoteTaskDetailState } from "./ports.js";
import { VersionedValue } from "./remoteControlVersioned.js";

export const WATCH_TTL_MS = 60_000;
export const ACTION_TIMEOUT_MS = 20_000;
const MAX_WATCHES_PER_WINDOW = 32;

export interface RemoteControlRelayDeps {
  now(): number;
  /** Main windows, front to back. */
  windowOrder(): number[];
  sendWindowState(windowId: number, state: RemoteControlWindowState): void;
  sendAction(windowId: number, action: RemoteControlAction): boolean;
  /** Relays a task start to a window; false when the window is gone. */
  sendStart(windowId: number, start: RemoteControlStart): boolean;
  /** Relays an artifact read or suggestion to a window; false when the window is gone or absent. */
  sendArtifactRequest?(windowId: number, request: RemoteControlArtifactRequest): boolean;
  sentMessages(): RemoteControlWindowState["sentMessages"];
}

interface Watch {
  windowId: number;
  value: VersionedValue<RemoteTaskDetailState>;
  lastRequestAt: number;
}

interface PendingAction {
  windowId: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: RelayActionResult) => void;
}

export interface RelayStartResult {
  outcome: RemoteControlStartOutcome;
  message?: string;
  taskId?: string;
  commandId?: string;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface RelayArtifactResult {
  outcome: RemoteControlArtifactResult["outcome"];
  message?: string;
  text?: string;
  versionHash?: string;
}

interface PendingArtifact {
  windowId: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: RelayArtifactResult) => void;
}

interface PendingStart {
  windowId: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: RelayStartResult) => void;
}

export interface RelayActionResult {
  outcome: RemoteControlActionOutcome;
  message?: string;
  commandId?: string;
  taskTitle?: string;
}

export class RemoteControlRelay {
  readonly tasks = new VersionedValue<RemoteTaskSummary[]>([]);
  /** Provider limits the windows reported (row 3163), newest observation per provider. */
  readonly limits = new VersionedValue<RemoteProviderLimit[]>([]);
  private readonly windowLimits = new Map<number, RemoteProviderLimit[]>();
  private limitsRefresh = 0;
  private active = false;
  private readonly windowTasks = new Map<number, RemoteTaskSummary[]>();
  /** The window that owns each task id. Sticky: window order never moves a task between windows. */
  private readonly owners = new Map<string, number>();
  private readonly watches = new Map<string, Watch>();
  private readonly pending = new Map<string, PendingAction>();
  private readonly windowStartTargets = new Map<number, RemoteStartTarget[]>();
  private readonly windowModels = new Map<number, RemoteStartModel[]>();
  private readonly pendingStarts = new Map<string, PendingStart>();
  private readonly windowOpenWorkspaces = new Map<number, RemoteStartTarget[]>();
  private readonly windowPeerThreads = new Map<number, PeerReadOnlyThreadSummary[]>();
  private readonly pendingArtifacts = new Map<string, PendingArtifact>();

  constructor(private readonly deps: RemoteControlRelayDeps) {}

  isActive(): boolean {
    return this.active;
  }

  /** Turning off drops every projection and fails every waiting action. */
  setActive(active: boolean): void {
    this.active = active;
    if (!active) {
      this.windowTasks.clear();
      this.windowStartTargets.clear();
      this.windowModels.clear();
      this.windowLimits.clear();
      this.limits.set([]);
      this.owners.clear();
      this.tasks.set([]);
      for (const watch of this.watches.values()) watch.value.release();
      this.watches.clear();
      for (const [actionId, action] of this.pending) {
        clearTimeout(action.timer);
        this.pending.delete(actionId);
        action.resolve({ outcome: "failed", message: "Remote control was turned off." });
      }
      for (const [startId, start] of this.pendingStarts) {
        clearTimeout(start.timer);
        this.pendingStarts.delete(startId);
        start.resolve({ outcome: "failed", message: "Remote control was turned off." });
      }
      this.windowOpenWorkspaces.clear();
      this.windowPeerThreads.clear();
      for (const [requestId, pending] of this.pendingArtifacts) {
        clearTimeout(pending.timer);
        this.pendingArtifacts.delete(requestId);
        pending.resolve({ outcome: "failed", message: "Remote control was turned off." });
      }
    }
    this.pushWindowStates();
  }

  pushWindowStates(): void {
    const sentMessages = this.deps.sentMessages();
    for (const windowId of this.deps.windowOrder()) {
      const watchedTaskIds = [...this.watches]
        .filter(([, watch]) => watch.windowId === windowId)
        .map(([taskId]) => taskId);
      this.deps.sendWindowState(windowId, {
        active: this.active,
        watchedTaskIds: this.active ? watchedTaskIds : [],
        limitsRefresh: this.limitsRefresh,
        sentMessages,
      });
    }
  }

  publishTasks(
    windowId: number,
    tasks: RemoteTaskSummary[],
    start: { startTargets: RemoteStartTarget[]; models: RemoteStartModel[]; openWorkspaces?: RemoteStartTarget[]; limits?: RemoteProviderLimit[]; peerThreads?: PeerReadOnlyThreadSummary[] } = { startTargets: [], models: [] },
  ): void {
    if (!this.active) return;
    this.windowLimits.set(windowId, start.limits ?? []);
    this.recomputeLimits();
    this.windowTasks.set(windowId, tasks);
    this.windowStartTargets.set(windowId, start.startTargets);
    this.windowModels.set(windowId, start.models);
    this.windowOpenWorkspaces.set(windowId, start.openWorkspaces ?? []);
    if (start.peerThreads) this.windowPeerThreads.set(windowId, start.peerThreads);
    else this.windowPeerThreads.delete(windowId);
    this.recomputeTasks();
  }

  /** Bounded, sanitized read-only thread summaries preserving workspaceIdentity across windows (Wave 2C). */
  readOnlyPeerThreads(): { threads: PeerReadOnlyThreadSummary[]; truncated: boolean } {
    if (!this.active) return { threads: [], truncated: false };
    const order = this.deps.windowOrder();
    const windows = [...new Set([...order.filter((id) => this.windowPeerThreads.has(id)), ...this.windowPeerThreads.keys()])];
    const collected: PeerReadOnlyThreadSummary[] = [];
    for (const windowId of windows) {
      for (const thread of this.windowPeerThreads.get(windowId) ?? []) collected.push(thread);
    }
    return projectPeerReadOnlyThreads({
      peerThreads: collected.length > 0 ? collected : undefined,
      tasks: this.tasks.get().value,
    });
  }

  /** A device asked for fresh provider limits: windows re-read them and report again. */
  requestLimitsRefresh(): void {
    if (!this.active) return;
    this.limitsRefresh += 1;
    this.pushWindowStates();
  }

  private recomputeLimits(): void {
    const byProvider = new Map<string, RemoteProviderLimit>();
    for (const windowId of this.deps.windowOrder()) {
      for (const limit of this.windowLimits.get(windowId) ?? []) {
        const current = byProvider.get(limit.provider);
        if (!current || Date.parse(limit.observedAt) > Date.parse(current.observedAt)) byProvider.set(limit.provider, limit);
      }
    }
    this.limits.set([...byProvider.values()].sort((left, right) => left.provider.localeCompare(right.provider)));
  }

  forgetWindow(windowId: number): void {
    this.windowLimits.delete(windowId);
    this.recomputeLimits();
    this.windowTasks.delete(windowId);
    this.windowOpenWorkspaces.delete(windowId);
    this.windowPeerThreads.delete(windowId);
    for (const [requestId, pending] of this.pendingArtifacts) {
      if (pending.windowId !== windowId) continue;
      clearTimeout(pending.timer);
      this.pendingArtifacts.delete(requestId);
      pending.resolve({ outcome: "failed", message: "The window closed on your Mac." });
    }
    this.windowStartTargets.delete(windowId);
    this.windowModels.delete(windowId);
    for (const [startId, start] of this.pendingStarts) {
      if (start.windowId !== windowId) continue;
      clearTimeout(start.timer);
      this.pendingStarts.delete(startId);
      start.resolve({ outcome: "failed", message: "The window closed on your Mac." });
    }
    for (const [taskId, watch] of this.watches) {
      if (watch.windowId !== windowId) continue;
      watch.value.set({ state: "unavailable" });
      this.watches.delete(taskId);
    }
    for (const [actionId, action] of this.pending) {
      if (action.windowId !== windowId) continue;
      clearTimeout(action.timer);
      this.pending.delete(actionId);
      action.resolve({ outcome: "failed", message: "The window closed on your Mac." });
    }
    this.recomputeTasks();
  }

  private recomputeTasks(): void {
    const order = this.deps.windowOrder();
    const windows = [...new Set([...order.filter((id) => this.windowTasks.has(id)), ...this.windowTasks.keys()])];
    const reports = (windowId: number, taskId: string) =>
      this.windowTasks.get(windowId)?.some((task) => task.taskId === taskId) === true;
    const merged: RemoteTaskSummary[] = [];
    const nextOwners = new Map<string, number>();
    for (const windowId of windows) {
      for (const task of this.windowTasks.get(windowId) ?? []) {
        if (nextOwners.has(task.taskId)) continue;
        // A task stays with the window that held it while that window still reports it, so a
        // second window reusing an id (a remote host's session, a restored copy) cannot take over
        // actions and reads meant for the first.
        const previous = this.owners.get(task.taskId);
        const owner = previous !== undefined && reports(previous, task.taskId) ? previous : windowId;
        nextOwners.set(task.taskId, owner);
        const summary = this.windowTasks.get(owner)?.find((candidate) => candidate.taskId === task.taskId) ?? task;
        merged.push(summary);
      }
    }
    this.owners.clear();
    for (const [taskId, owner] of nextOwners) this.owners.set(taskId, owner);
    let moved = false;
    for (const [taskId, watch] of this.watches) {
      const owner = nextOwners.get(taskId);
      if (owner === undefined || owner === watch.windowId) continue;
      // The task moved to another window: the old window's detail no longer applies.
      watch.windowId = owner;
      watch.value.set({ state: "loading" });
      moved = true;
    }
    this.tasks.set(merged);
    if (moved) this.pushWindowStates();
  }

  /** The window that owns a task (the first to report it, until it stops reporting it), or null. */
  ownerOf(taskId: string): number | null {
    return this.owners.get(taskId) ?? null;
  }

  taskTitle(taskId: string): string | undefined {
    const owner = this.owners.get(taskId);
    if (owner === undefined) return undefined;
    return this.windowTasks.get(owner)?.find((candidate) => candidate.taskId === taskId)?.title;
  }

  watchTask(taskId: string): VersionedValue<RemoteTaskDetailState> | null {
    if (!this.active) return null;
    const owner = this.ownerOf(taskId);
    const existing = this.watches.get(taskId);
    if (existing && existing.windowId === owner) {
      existing.lastRequestAt = this.deps.now();
      return existing.value;
    }
    if (owner === null) return existing?.value ?? null;
    const perWindow = [...this.watches].filter(([, watch]) => watch.windowId === owner);
    if (perWindow.length >= MAX_WATCHES_PER_WINDOW) {
      const [oldestId] = perWindow.sort(([, a], [, b]) => a.lastRequestAt - b.lastRequestAt)[0]!;
      this.watches.delete(oldestId);
    }
    const watch: Watch = {
      windowId: owner,
      value: existing?.value ?? new VersionedValue<RemoteTaskDetailState>({ state: "loading" }),
      lastRequestAt: this.deps.now(),
    };
    this.watches.set(taskId, watch);
    this.pushWindowStates();
    return watch.value;
  }

  publishDetail(windowId: number, report: RemoteControlTaskDetailReport): void {
    const watch = this.watches.get(report.taskId);
    if (!watch || watch.windowId !== windowId) return;
    watch.value.set(report.detail ? { state: "ready", detail: report.detail } : { state: "unavailable" });
  }

  /** Ends watches no device asked about for a minute. */
  expireWatches(): void {
    const cutoff = this.deps.now() - WATCH_TTL_MS;
    let changed = false;
    for (const [taskId, watch] of this.watches) {
      if (watch.lastRequestAt > cutoff) continue;
      this.watches.delete(taskId);
      changed = true;
    }
    if (changed) this.pushWindowStates();
  }

  act(
    taskId: string,
    request: RemoteControlActionRequest,
    device: { id: string; name: string },
    timeoutMs = ACTION_TIMEOUT_MS,
    files?: ReadonlyArray<{
      uploadId: string;
      path: string;
      fileName: string;
      mime: string;
      bytes: number;
    }>,
  ): Promise<RelayActionResult> {
    const taskTitle = this.taskTitle(taskId);
    const owner = this.active ? this.ownerOf(taskId) : null;
    if (owner === null) {
      return Promise.resolve({ outcome: "failed", message: "This task is not open on your Mac." });
    }
    if (request.action === "answer") {
      // A projection may veto an answer, never authorize one. The owner checks its live state.
      const watch = this.watches.get(taskId);
      const current = watch?.windowId === owner ? watch.value.get().value : undefined;
      const pending = current?.state === "ready" ? current.detail.pending : undefined;
      if (pending?.kind === "question" && pending.interactionId === request.interactionId && pending.questionKind === "secret") {
        return Promise.resolve({ outcome: "refused", message: "Secrets are never sent from a phone. Enter this secret on your Mac." });
      }
    }
    const actionId = randomUUID();
    return new Promise<RelayActionResult>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(actionId)) return;
        resolve({ outcome: "failed", message: "The Mac did not answer. Try again or use the Mac.", ...(taskTitle ? { taskTitle } : {}) });
      }, timeoutMs);
      this.pending.set(actionId, {
        windowId: owner,
        timer,
        resolve: (result) => resolve({ ...result, ...(taskTitle ? { taskTitle } : {}) }),
      });
      const sent = this.deps.sendAction(owner, {
        actionId,
        taskId,
        request,
        device,
        ...(files && files.length > 0 ? { files: [...files] } : {}),
      });
      if (!sent) {
        clearTimeout(timer);
        this.pending.delete(actionId);
        resolve({ outcome: "failed", message: "The window on your Mac is not available." });
      }
    });
  }

  /** A window's answer; answers from another window than the one asked are ignored. */
  resolveAction(windowId: number, result: RemoteControlActionResult): void {
    const pending = this.pending.get(result.actionId);
    if (!pending || pending.windowId !== windowId) return;
    this.pending.delete(result.actionId);
    clearTimeout(pending.timer);
    pending.resolve({
      outcome: result.outcome,
      ...(result.message ? { message: result.message } : {}),
      ...(result.commandId ? { commandId: result.commandId } : {}),
    });
  }

  // ── Starting tasks (specs/remote-control.md, "Starting tasks from a paired device") ──

  private orderedWindows(): number[] {
    return [...new Set([...this.deps.windowOrder(), ...this.windowStartTargets.keys()])];
  }

  /** The frontmost window that reported this project open, or null. */
  startOwnerOf(target: RemoteStartTarget): number | null {
    if (!this.active) return null;
    for (const windowId of this.orderedWindows()) {
      if (this.windowStartTargets.get(windowId)?.some((candidate) => sameRemoteStartTarget(candidate, target))) return windowId;
    }
    return null;
  }

  /** The models of a window, or of the frontmost window that reported any. */
  models(windowId?: number): RemoteStartModel[] {
    if (windowId !== undefined) return this.windowModels.get(windowId) ?? [];
    for (const id of this.orderedWindows()) {
      const models = this.windowModels.get(id);
      if (models && models.length > 0) return models;
    }
    return [];
  }

  start(
    input: Omit<RemoteControlStart, "startId">,
    windowId: number,
    timeoutMs = ACTION_TIMEOUT_MS,
  ): Promise<RelayStartResult> {
    if (!this.active) return Promise.resolve({ outcome: "failed", message: "Remote control is off." });
    const startId = randomUUID();
    return new Promise<RelayStartResult>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingStarts.delete(startId)) return;
        resolve({ outcome: "failed", message: "The Mac did not answer. Try again or use the Mac." });
      }, timeoutMs);
      this.pendingStarts.set(startId, { windowId, timer, resolve });
      const sent = this.deps.sendStart(windowId, { ...input, startId });
      if (!sent) {
        clearTimeout(timer);
        this.pendingStarts.delete(startId);
        resolve({ outcome: "failed", message: "The window on your Mac is not available." });
      }
    });
  }

  /** A window's answer to a start; answers from another window than the one asked are ignored. */
  resolveStart(windowId: number, result: RemoteControlStartResult): void {
    const pending = this.pendingStarts.get(result.startId);
    if (!pending || pending.windowId !== windowId) return;
    this.pendingStarts.delete(result.startId);
    clearTimeout(pending.timer);
    pending.resolve({
      outcome: result.outcome,
      ...(result.message ? { message: result.message } : {}),
      ...(result.outcome === "done" && result.taskId ? { taskId: result.taskId } : {}),
      ...(result.outcome === "done" && result.commandId ? { commandId: result.commandId } : {}),
    });
  }

  // ── Shared artifacts (specs/remote-control-shared-artifacts-row1364.md) ──

  /**
   * The frontmost window that reported the artifact's project open, by workspace key and remote
   * flag (never by path alone), or null.
   */
  artifactOwnerOf(scope: Pick<RemoteArtifactScope, "workspace" | "remote">): number | null {
    if (!this.active) return null;
    const target = { workspace: scope.workspace, remote: scope.remote };
    for (const windowId of [...new Set([...this.deps.windowOrder(), ...this.windowOpenWorkspaces.keys()])]) {
      if (this.windowOpenWorkspaces.get(windowId)?.some((candidate) => sameRemoteStartTarget(candidate, target))) return windowId;
    }
    return null;
  }

  /** Relays a read or a suggestion to the window that has the project open. */
  requestArtifact(
    request: DistributiveOmit<RemoteControlArtifactRequest, "requestId"> & { requestId?: string },
    timeoutMs = ACTION_TIMEOUT_MS,
  ): Promise<RelayArtifactResult> {
    const owner = this.artifactOwnerOf(request.scope);
    if (owner === null || !this.deps.sendArtifactRequest) {
      return Promise.resolve({ outcome: "failed", message: "This artifact is not open on your Mac." });
    }
    const requestId = request.requestId ?? randomUUID();
    return new Promise<RelayArtifactResult>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingArtifacts.delete(requestId)) return;
        resolve({ outcome: "failed", message: "The Mac did not answer. Try again or use the Mac." });
      }, timeoutMs);
      this.pendingArtifacts.set(requestId, { windowId: owner, timer, resolve });
      const sent = this.deps.sendArtifactRequest!(owner, { ...request, requestId } as RemoteControlArtifactRequest);
      if (!sent) {
        clearTimeout(timer);
        this.pendingArtifacts.delete(requestId);
        resolve({ outcome: "failed", message: "The window on your Mac is not available." });
      }
    });
  }

  /** A window's answer; answers from another window than the one asked are ignored. */
  resolveArtifact(windowId: number, result: RemoteControlArtifactResult): void {
    const pending = this.pendingArtifacts.get(result.requestId);
    if (!pending || pending.windowId !== windowId) return;
    this.pendingArtifacts.delete(result.requestId);
    clearTimeout(pending.timer);
    pending.resolve({
      outcome: result.outcome,
      ...(result.message ? { message: result.message } : {}),
      ...(result.text !== undefined ? { text: result.text } : {}),
      ...(result.versionHash ? { versionHash: result.versionHash } : {}),
    });
  }
}
