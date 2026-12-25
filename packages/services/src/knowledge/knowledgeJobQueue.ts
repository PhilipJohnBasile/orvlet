// Index job scheduling for knowledge collections. Power pauses defer only automatic watch refreshes.
export type KnowledgeIndexReason = "manual" | "watch";
export interface KnowledgeJobQueue {
  schedule(id: string, reason?: KnowledgeIndexReason): void;
  cancel(id: string): void;
  generationOf(id: string): number;
  setPowerPaused(paused: boolean): void;
  whenIdle(): Promise<void>;
  dispose(reason: string): void;
}

export function createKnowledgeJobQueue(options: {
  run: (id: string, signal: AbortSignal, generation: number, reason: KnowledgeIndexReason) => Promise<void>;
  onQueued: (id: string) => void;
}): KnowledgeJobQueue {
  const generations = new Map<string, number>();
  const queue: string[] = [];
  const reasons = new Map<string, KnowledgeIndexReason>();
  const rerunReasons = new Map<string, KnowledgeIndexReason>();
  const pendingWatch = new Set<string>();
  let active: { id: string; reason: KnowledgeIndexReason; controller: AbortController } | undefined;
  let idleWaiters: (() => void)[] = [];
  let powerPaused = false;
  let disposed = false;

  const generationOf = (id: string): number => generations.get(id) ?? 0;

  function settleIdle(): void {
    if (active || queue.length > 0 || pendingWatch.size > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolveWaiter of waiters) resolveWaiter();
  }

  function pump(): void {
    if (active || disposed) return;
    const position = powerPaused ? queue.findIndex((id) => reasons.get(id) !== "watch") : 0;
    if (position < 0 || queue.length === 0) {
      settleIdle();
      return;
    }
    const [id] = queue.splice(position, 1);
    if (!id) {
      settleIdle();
      return;
    }
    const controller = new AbortController();
    const reason = reasons.get(id) ?? "manual";
    reasons.delete(id);
    active = { id, reason, controller };
    void options.run(id, controller.signal, generationOf(id), reason)
      .catch(() => undefined)
      .finally(() => {
        active = undefined;
        const rerunReason = rerunReasons.get(id);
        rerunReasons.delete(id);
        if (rerunReason) schedule(id, rerunReason);
        pump();
        settleIdle();
      });
  }

  function schedule(id: string, reason: KnowledgeIndexReason = "manual"): void {
    if (disposed) return;
    if (reason === "watch" && powerPaused) {
      pendingWatch.add(id);
      options.onQueued(id);
      settleIdle();
      return;
    }
    if (reason === "manual") pendingWatch.delete(id);
    if (!reasons.has(id) || reason === "manual") reasons.set(id, reason);
    if (active?.id === id) {
      if (reason === "manual" || !rerunReasons.has(id)) rerunReasons.set(id, reason);
      return;
    }
    if (!queue.includes(id)) queue.push(id);
    options.onQueued(id);
    pump();
  }

  function cancel(id: string): void {
    generations.set(id, generationOf(id) + 1);
    const position = queue.indexOf(id);
    if (position >= 0) queue.splice(position, 1);
    pendingWatch.delete(id);
    rerunReasons.delete(id);
    reasons.delete(id);
    if (active?.id === id) active.controller.abort(new Error("Indexing was cancelled."));
    settleIdle();
  }

  function setPowerPaused(paused: boolean): void {
    if (disposed || powerPaused === paused) return;
    powerPaused = paused;
    if (paused) {
      for (let position = queue.length - 1; position >= 0; position -= 1) {
        const id = queue[position];
        if (id && reasons.get(id) === "watch") {
          queue.splice(position, 1);
          reasons.delete(id);
          pendingWatch.add(id);
        }
      }
      if (active?.reason === "watch") {
        if (!rerunReasons.has(active.id)) rerunReasons.set(active.id, "watch");
        active.controller.abort(new Error("Indexing is paused by the Engine power policy."));
      }
    } else {
      const pending = [...pendingWatch];
      pendingWatch.clear();
      for (const id of pending) schedule(id, "watch");
    }
    pump();
    settleIdle();
  }

  return {
    schedule,
    cancel,
    generationOf,
    setPowerPaused,
    whenIdle() {
      if (!active && queue.length === 0 && pendingWatch.size === 0) return Promise.resolve();
      return new Promise((resolveWaiter) => idleWaiters.push(resolveWaiter));
    },
    dispose(reason) {
      disposed = true;
      queue.length = 0;
      pendingWatch.clear();
      rerunReasons.clear();
      reasons.clear();
      active?.controller.abort(new Error(reason));
      settleIdle();
    },
  };
}
