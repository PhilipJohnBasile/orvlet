// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Asynchronous post-turn checkpoint capture lane (specs/runtime-scaling.md, row 3302).
// Settles completed turns durably before running post-turn checkpoint/diff capture serialized
// per task, with generation and abort guards so newer turns or shutdown supersede stale captures.

export interface AsyncCheckpointScope {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string;
}

export interface AsyncCheckpointOutcome<T> {
  status: "captured" | "superseded" | "failed";
  generation: number;
  value?: T;
  error?: string;
}

interface LaneState {
  generation: number;
  tail: Promise<void>;
  activeAbort: AbortController | null;
}

function laneKey(scope: AsyncCheckpointScope): string {
  const workspaceKey = scope.workspaceIdentity?.trim() || scope.workspacePath;
  return `${workspaceKey}\u0000${scope.sessionId}`;
}

export class AsyncPostTurnCheckpointQueue {
  private readonly lanes = new Map<string, LaneState>();
  private disposed = false;

  /**
   * Advances the task's generation and aborts any in-flight capture for that task (call when a
   * new turn begins or the task stops/closes).
   */
  supersede(scope: AsyncCheckpointScope): number {
    const key = laneKey(scope);
    const lane = this.getOrCreateLane(key);
    lane.generation += 1;
    lane.activeAbort?.abort(new Error("Superseded by newer turn"));
    lane.activeAbort = null;
    return lane.generation;
  }

  /**
   * Schedules a post-turn checkpoint capture on the task's serialized lane without blocking turn
   * settlement. Returns a handle resolving to the capture outcome once the background lane runs.
   */
  schedule<T>(
    scope: AsyncCheckpointScope,
    capture: (signal: AbortSignal) => Promise<T>,
    onSettled?: (outcome: AsyncCheckpointOutcome<T>) => void,
  ): { generation: number; done: Promise<AsyncCheckpointOutcome<T>> } {
    const key = laneKey(scope);
    const lane = this.getOrCreateLane(key);
    const generation = ++lane.generation;
    lane.activeAbort?.abort(new Error("Superseded by newer checkpoint capture"));
    lane.activeAbort = null;

    if (this.disposed) {
      const outcome: AsyncCheckpointOutcome<T> = { status: "superseded", generation };
      onSettled?.(outcome);
      return { generation, done: Promise.resolve(outcome) };
    }

    const done = lane.tail.then(async (): Promise<AsyncCheckpointOutcome<T>> => {
      if (this.disposed || lane.generation !== generation) {
        const outcome: AsyncCheckpointOutcome<T> = { status: "superseded", generation };
        onSettled?.(outcome);
        return outcome;
      }
      const controller = new AbortController();
      lane.activeAbort = controller;
      try {
        const value = await capture(controller.signal);
        if (this.disposed || controller.signal.aborted || lane.generation !== generation) {
          const outcome: AsyncCheckpointOutcome<T> = { status: "superseded", generation };
          onSettled?.(outcome);
          return outcome;
        }
        const outcome: AsyncCheckpointOutcome<T> = { status: "captured", generation, value };
        onSettled?.(outcome);
        return outcome;
      } catch (error) {
        const outcome: AsyncCheckpointOutcome<T> =
          this.disposed || controller.signal.aborted || lane.generation !== generation
            ? { status: "superseded", generation }
            : {
                status: "failed",
                generation,
                error: error instanceof Error ? error.message : String(error),
              };
        onSettled?.(outcome);
        return outcome;
      } finally {
        if (lane.activeAbort === controller) lane.activeAbort = null;
      }
    });

    lane.tail = done.then(
      () => undefined,
      () => undefined,
    );
    return { generation, done };
  }

  /** Waits for currently queued captures on one task lane to finish (useful in tests & clean drain). */
  async drain(scope: AsyncCheckpointScope): Promise<void> {
    await this.lanes.get(laneKey(scope))?.tail;
  }

  dispose(): void {
    this.disposed = true;
    for (const lane of this.lanes.values()) {
      lane.generation += 1;
      lane.activeAbort?.abort(new Error("Checkpoint queue disposed"));
      lane.activeAbort = null;
    }
    this.lanes.clear();
  }

  private getOrCreateLane(key: string): LaneState {
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { generation: 0, tail: Promise.resolve(), activeAbort: null };
      this.lanes.set(key, lane);
    }
    return lane;
  }
}

export { AsyncPostTurnCheckpointQueue as AsyncTurnCheckpointCoordinator };
