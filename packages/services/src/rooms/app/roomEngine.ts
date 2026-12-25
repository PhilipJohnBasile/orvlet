// Rooms (specs/model-rooms.md): the Local Host's single owner of every room. It keeps the snapshots,
// admits commands, starts and invalidates run loops, persists every state change and stops all
// rooms when the Host is disposed (app quit).
import { randomUUID } from "node:crypto";
import { Emitter } from "@orvlet/rpc";
import type { RoomConfig, RoomListItem, RoomSnapshot, RoomStopReason, RoomStreamEvent } from "@orvlet/shared/model-rooms";
import type { IRoomService, RoomControlRequest, RoomWorkspaceRef } from "../contract.js";
import { alignStats, roomMatches, roomToMarkdown, speakersOf, toListItem, workspaceKeyOfScope } from "../domain/roomModel.js";
import { checkConfigUpdate, createRoomSnapshot, exportFileName, recoverRoom, validateRoomConfig } from "../domain/roomLifecycle.js";
import { LiveRoomRunner, type LiveHost } from "./liveLoop.js";
import { RoomLocalLane } from "./localLane.js";
import type { RoomEngineDeps } from "./ports.js";
import { applyControl, applyUserMessage, type RoomControlEffects } from "./roomControls.js";
import { finishRoom, runRoomLoop, summarizeRoomNow } from "./roomLoop.js";

interface ActiveRun {
  token: number;
  /** Requests in flight and their operation ids (several at once in live mode). */
  controllers: Map<AbortController, string>;
  live?: LiveRoomRunner;
}

const BUSY = new Set(["running", "waiting-for-approval"]);

export class RoomEngine implements IRoomService, LiveHost {
  readonly deps: LiveHost["deps"];
  readonly #lanes = new Map<string, RoomLocalLane>();

  laneFor(key: string): RoomLocalLane {
    let lane = this.#lanes.get(key);
    if (!lane) {
      lane = new RoomLocalLane();
      this.#lanes.set(key, lane);
    }
    return lane;
  }
  readonly #store: RoomEngineDeps["store"];
  readonly #defaultWorkspace: () => RoomWorkspaceRef;
  readonly #isRemoteIdentity: (identity: string) => boolean;
  readonly #rooms = new Map<string, RoomSnapshot>();
  readonly #runs = new Map<string, ActiveRun>();
  readonly #writes = new Map<string, Promise<void>>();
  readonly #changed = new Emitter<RoomSnapshot>();
  readonly #streamed = new Emitter<RoomStreamEvent>();
  readonly #deleted = new Emitter<{ roomId: string }>();
  #loaded: Promise<void> | null = null;
  #nextToken = 0;
  #disposed = false;

  readonly onDidChangeRoom = this.#changed.event;
  readonly onDidStreamRoom = this.#streamed.event;
  readonly onDidDeleteRoom = this.#deleted.event;

  constructor(deps: RoomEngineDeps & { isRemoteIdentity?: (identity: string) => boolean }) {
    this.deps = {
      agent: deps.agent,
      now: deps.now ?? Date.now,
      newId: deps.newId ?? randomUUID,
      ...(deps.logger ? { logger: deps.logger } : {}),
    };
    this.#store = deps.store;
    this.#defaultWorkspace = deps.defaultWorkspace;
    this.#isRemoteIdentity = deps.isRemoteIdentity ?? (() => false);
  }

  // ---- RoomLoopHost ----

  get(roomId: string): RoomSnapshot | undefined {
    return this.#rooms.get(roomId);
  }

  isCurrent(roomId: string, token: number): boolean {
    return !this.#disposed && this.#runs.get(roomId)?.token === token;
  }

  setInFlight(roomId: string, token: number, controller: AbortController, operationId: string): void {
    const run = this.#runs.get(roomId);
    if (run && run.token === token) {
      run.controllers.set(controller, operationId);
    } else {
      controller.abort(new DOMException("The room is no longer running this request", "AbortError"));
    }
  }

  clearInFlight(roomId: string, controller: AbortController): void {
    this.#runs.get(roomId)?.controllers.delete(controller);
  }

  stopLive(roomId: string, reason: RoomStopReason, detail: string): void {
    const room = this.#rooms.get(roomId);
    if (room) this.#stop(room, reason, detail);
  }

  commit(room: RoomSnapshot, options?: { persist?: boolean }): void {
    room.updatedAt = this.deps.now();
    if (options?.persist !== false) this.#persist(room);
    this.#changed.fire(room);
  }

  stream(event: RoomStreamEvent): void {
    this.#streamed.fire(event);
  }

  workspaceOf(room: RoomSnapshot): RoomWorkspaceRef {
    const scope = room.config.scope;
    if (scope.kind === "project") {
      return { workspacePath: scope.workspacePath, ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}) };
    }
    return this.#defaultWorkspace();
  }

  // ---- IRoomService ----

  async listRooms(params: { workspace?: RoomWorkspaceRef; query?: string }): Promise<RoomListItem[]> {
    await this.#ensureLoaded();
    const key = params?.workspace ? params.workspace.workspaceIdentity?.trim() || params.workspace.workspacePath : null;
    return [...this.#rooms.values()]
      .filter((room) => room.config.scope.kind === "global" || (key !== null && workspaceKeyOfScope(room.config) === key))
      .filter((room) => roomMatches(room, params?.query ?? ""))
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map(toListItem);
  }

  async getRoom(params: { roomId: string }): Promise<RoomSnapshot | null> {
    await this.#ensureLoaded();
    return this.#rooms.get(params.roomId) ?? null;
  }

  async createRoom(params: { config: RoomConfig }): Promise<RoomSnapshot> {
    await this.#ensureLoaded();
    const config = validateRoomConfig(params.config, this.#isRemoteIdentity);
    const room = createRoomSnapshot(config, this.deps.newId(), this.deps.now());
    this.#rooms.set(room.roomId, room);
    this.commit(room);
    this.deps.logger?.info("Room created", { roomId: room.roomId, mode: config.turnMode, participants: config.participants.length });
    return room;
  }

  async updateRoom(params: { roomId: string; config: RoomConfig }): Promise<RoomSnapshot> {
    const room = await this.#require(params.roomId);
    if (BUSY.has(room.run.status) || this.#inFlight(room.roomId)) {
      throw new Error("Pause or stop the room before changing its settings.");
    }
    const config = validateRoomConfig(params.config, this.#isRemoteIdentity);
    checkConfigUpdate(room, config);
    room.config = config;
    room.stats = alignStats(config, room.stats);
    if (room.run.turnBudget < config.limits.maxTurns) room.run.turnBudget = config.limits.maxTurns;
    if (room.run.nextSpeakerId && !speakersOf(config).some((speaker) => speaker.id === room.run.nextSpeakerId)) room.run.nextSpeakerId = undefined;
    this.commit(room);
    return room;
  }

  async deleteRoom(params: { roomId: string }): Promise<void> {
    const room = await this.#require(params.roomId);
    this.#invalidate(room.roomId);
    this.#rooms.delete(room.roomId);
    await (this.#writes.get(room.roomId) ?? Promise.resolve());
    await this.#store.remove(room.roomId);
    this.#deleted.fire({ roomId: room.roomId });
  }

  async controlRoom(params: RoomControlRequest): Promise<RoomSnapshot> {
    const room = await this.#require(params.roomId);
    if (params.action === "run" || params.action === "step") this.#start(room, params.action === "step");
    else if (params.action === "stop") this.#stop(room, "stopped-by-user", "Stopped.");
    else applyControl(room, params, this.#effects);
    return room;
  }

  async postMessage(params: { roomId: string; text: string }): Promise<RoomSnapshot> {
    const room = await this.#require(params.roomId);
    applyUserMessage(room, params.text, this.#effects);
    return room;
  }

  async answerApproval(params: { roomId: string; operationId: string; requestId: string; decision: "allow" | "deny" }): Promise<RoomSnapshot> {
    const room = await this.#require(params.roomId);
    const pending = room.run.pendingApprovals?.find((entry) => entry.operationId === params.operationId && entry.requestId === params.requestId);
    const inFlight = [...(this.#runs.get(room.roomId)?.controllers.values() ?? [])].includes(params.operationId);
    if (!pending || !inFlight) throw new Error("This approval is no longer waiting.");
    const remaining = (room.run.pendingApprovals ?? []).filter((entry) => entry !== pending);
    room.run.pendingApprovals = remaining.length ? remaining : undefined;
    if (room.run.status === "waiting-for-approval" && !remaining.length) room.run.status = "running";
    this.commit(room);
    await this.deps.agent.answerApproval(this.workspaceOf(room), {
      operationId: params.operationId,
      requestId: params.requestId,
      decision: params.decision === "allow" ? "allow" : "deny",
    });
    return room;
  }

  async summarizeRoom(params: { roomId: string }): Promise<RoomSnapshot> {
    const room = await this.#require(params.roomId);
    if (BUSY.has(room.run.status) || this.#inFlight(room.roomId)) {
      throw new Error("Pause the room or wait for it to finish before summarising.");
    }
    if (!room.messages.some((message) => message.kind === "turn")) throw new Error("There is nothing to summarise yet.");
    const token = this.#newRun(room.roomId);
    try {
      await summarizeRoomNow(this, room, token, "throw");
    } finally {
      if (this.isCurrent(room.roomId, token)) this.#runs.delete(room.roomId);
    }
    return room;
  }

  async exportRoom(params: { roomId: string }): Promise<{ fileName: string; markdown: string }> {
    const room = await this.#require(params.roomId);
    return { fileName: exportFileName(room), markdown: roomToMarkdown(room) };
  }

  // ---- lifecycle ----

  /** App quit: cancel every request, save every running room as stopped, wait for the files. */
  async disposeAllAndWait(): Promise<void> {
    for (const room of this.#rooms.values()) {
      if (this.#inFlight(room.roomId) || BUSY.has(room.run.status)) {
        this.#stop(room, "app-quit", "Orvlet quit while this room was running.");
      }
    }
    this.#disposed = true;
    await Promise.allSettled(this.#writes.values());
    this.#changed.dispose();
    this.#streamed.dispose();
    this.#deleted.dispose();
  }

  disposeAll(): void {
    void this.disposeAllAndWait();
  }

  // ---- internals ----

  readonly #effects: RoomControlEffects = {
    now: () => this.deps.now(),
    newId: () => this.deps.newId(),
    commit: (room) => this.commit(room),
    resume: (room) => this.#resume(room),
    live: (roomId) => this.#runs.get(roomId)?.live,
  };

  #inFlight(roomId: string): boolean {
    return (this.#runs.get(roomId)?.controllers.size ?? 0) > 0;
  }

  async #ensureLoaded(): Promise<void> {
    this.#loaded ??= (async () => {
      for (const stored of await this.#store.list()) {
        const { room, changed } = recoverRoom(stored);
        room.stats = alignStats(room.config, room.stats);
        this.#rooms.set(room.roomId, room);
        if (changed) this.#persist(room);
      }
    })();
    await this.#loaded;
  }

  async #require(roomId: string): Promise<RoomSnapshot> {
    await this.#ensureLoaded();
    const room = this.#rooms.get(roomId);
    if (!room) throw new Error("This room no longer exists.");
    return room;
  }

  #persist(room: RoomSnapshot): void {
    if (this.#disposed || !this.#rooms.has(room.roomId)) return;
    const copy = JSON.parse(JSON.stringify(room)) as RoomSnapshot;
    const previous = this.#writes.get(room.roomId) ?? Promise.resolve();
    const next = previous
      .then(() => this.#store.write(copy))
      .catch((error: unknown) => this.deps.logger?.warn("Room could not be saved", { roomId: room.roomId, error: String(error) }));
    this.#writes.set(room.roomId, next);
  }

  #newRun(roomId: string): number {
    this.#invalidate(roomId);
    this.#nextToken += 1;
    this.#runs.set(roomId, { token: this.#nextToken, controllers: new Map() });
    return this.#nextToken;
  }

  #invalidate(roomId: string): void {
    const run = this.#runs.get(roomId);
    this.#runs.delete(roomId);
    run?.live?.dispose();
    for (const controller of run?.controllers.keys() ?? []) controller.abort(new DOMException("Room request stopped", "AbortError"));
  }

  #start(room: RoomSnapshot, stepOnly: boolean): void {
    if (this.#disposed) throw new Error("Orvlet is closing.");
    if (BUSY.has(room.run.status) && this.#runs.has(room.roomId)) {
      room.run.pauseRequested = false;
      room.run.detail = undefined;
      this.commit(room);
      return;
    }
    if (room.run.status === "waiting-for-user") return;
    if (stepOnly && room.config.turnMode === "live") throw new Error("Step is not available in live mode; use Run and Pause.");
    if (room.run.stopReason === "verdict") throw new Error("The judge has decided. Start a new room to debate again.");
    if (room.run.stopReason === "max-turns" && room.run.turnCount >= room.run.turnBudget) {
      room.run.turnBudget = room.run.turnCount + room.config.limits.maxTurns;
    }
    room.run.status = "running";
    room.run.stopReason = undefined;
    room.run.detail = undefined;
    room.run.pauseRequested = false;
    room.run.repetitionStrikes = 0;
    for (const stats of room.stats) if (stats.status === "error") stats.status = "waiting";
    this.commit(room);
    void this.#markLocalParticipants(room);
    if (room.config.turnMode === "live") {
      const token = this.#newRun(room.roomId);
      const runner = new LiveRoomRunner(this, room.roomId, token);
      this.#runs.get(room.roomId)!.live = runner;
      runner.tick();
    } else {
      this.#loop(room.roomId, stepOnly);
    }
  }

  /** Participants that share a local model server with another participant ("they take turns"). */
  async #markLocalParticipants(room: RoomSnapshot): Promise<void> {
    const byLane = new Map<string, string[]>();
    for (const participant of room.config.participants) {
      const key = await this.deps.agent.localLaneKey(participant.selection);
      if (key) byLane.set(key, [...(byLane.get(key) ?? []), participant.id]);
    }
    const local = [...byLane.values()].filter((ids) => ids.length > 1).flat();
    const before = JSON.stringify(room.run.localParticipantIds ?? []);
    room.run.localParticipantIds = local.length ? local : undefined;
    if (JSON.stringify(local) !== before) this.commit(room);
  }

  #resume(room: RoomSnapshot): void {
    room.run.status = "running";
    room.run.waitingFor = undefined;
    room.run.detail = undefined;
    this.commit(room);
    this.#loop(room.roomId, false);
  }

  #loop(roomId: string, stepOnly: boolean): void {
    const token = this.#newRun(roomId);
    void runRoomLoop(this, roomId, token, stepOnly)
      .catch((error: unknown) => this.deps.logger?.warn("Room loop failed", { roomId, error: String(error) }))
      .finally(() => {
        if (this.#runs.get(roomId)?.token === token && !this.#inFlight(roomId)) this.#runs.delete(roomId);
      });
  }

  #stop(room: RoomSnapshot, reason: RoomStopReason, detail: string): void {
    this.#invalidate(room.roomId);
    room.messages = room.messages.filter((message) => message.status !== "streaming" || message.text.length > 0);
    for (const message of room.messages) if (message.status === "streaming") message.status = "stopped";
    room.run.pendingApprovals = undefined;
    room.run.currentSpeakerId = undefined;
    finishRoom(room, reason, detail);
    this.commit(room);
  }
}

export function createRoomService(
  deps: RoomEngineDeps & { isRemoteIdentity?: (identity: string) => boolean },
): RoomEngine {
  return new RoomEngine(deps);
}
