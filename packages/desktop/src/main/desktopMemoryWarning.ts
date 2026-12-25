// Critical-memory warning (specs/memory-pressure-warning.md, row 2773): once a minute Main reads the system's free
// memory and, when it is critical, shows one local notification that names the biggest Orvlet processes.
// Nothing is sent anywhere; the timer only reads memory counters.
import { existsSync } from "node:fs";
import { app, Notification } from "electron";
import {
  createMemoryPressureTracker,
  describeMemoryAction,
  shrunkContextTokens,
  type EngineMemoryFacts,
  type MemoryConsumer,
  type MemoryWarning,
} from "@orvlet/shared/memoryPressure";

const CHECK_INTERVAL_MS = Number(process.env.ORVLET_TEST_MEMORY_CHECK_MS) > 0 ? Number(process.env.ORVLET_TEST_MEMORY_CHECK_MS) : 60_000;

/** Acceptance runs force a reading with `ORVLET_TEST_SYSTEM_MEMORY_KB=<total>,<free>`; nothing else changes. */
function readSystemMemory(): { total: number; free: number } {
  const forced = /^(\d+),(\d+)$/u.exec(process.env.ORVLET_TEST_SYSTEM_MEMORY_KB ?? "");
  const gate = process.env.ORVLET_TEST_MEMORY_FORCE_FILE;
  if (forced && (!gate || existsSync(gate))) return { total: Number(forced[1]), free: Number(forced[2]) };
  const info = process.getSystemMemoryInfo();
  return { total: info.total, free: info.free };
}

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

const PROCESS_LABELS: Record<string, string> = {
  Browser: "Orvlet main",
  Tab: "Orvlet window",
  GPU: "Graphics",
  Utility: "Orvlet host or agent",
};

function consumersFromMetrics(): MemoryConsumer[] {
  const byName = new Map<string, number>();
  for (const metric of app.getAppMetrics()) {
    const name = PROCESS_LABELS[metric.type] ?? metric.type;
    byName.set(name, (byName.get(name) ?? 0) + metric.memory.workingSetSize * 1024);
  }
  return [...byName.entries()].map(([name, bytes]) => ({ name, bytes }));
}

/** The on-device engine as the warning needs it (row 2780); the supervisor satisfies this. */
export interface MemoryWarningEngine {
  /** The loaded model and its memory from the engine's own status, or null when none is loaded. */
  loaded(): EngineMemoryFacts | null;
  unload(): Promise<unknown>;
  /** Reloads the loaded model with a smaller context. */
  reload(modelId: string, contextTokens: number): Promise<unknown>;
}

const ACTION_LABELS = { unload: "Unload model", "shrink-context": "Shrink context" } as const;

export function createDesktopMemoryWarning(logger: Logger, engine?: MemoryWarningEngine) {
  const tracker = createMemoryPressureTracker();
  const retained = new Set<Notification>();
  let interval: ReturnType<typeof setInterval> | null = null;

  const show = (warning: MemoryWarning, onAction?: (index: number) => void) => {
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title: warning.title,
      body: warning.body,
      silent: true,
      ...(warning.actions.length > 0 ? { actions: warning.actions.map((action) => ({ type: "button" as const, text: ACTION_LABELS[action] })) } : {}),
    });
    retained.add(notification);
    notification.once("close", () => retained.delete(notification));
    notification.once("click", () => retained.delete(notification));
    if (onAction) notification.once("action", (_event, index) => onAction(index));
    notification.show();
  };

  /** Runs the chosen action and reports the free memory measured on this Mac before and after. */
  const act = async (action: "unload" | "shrink-context", facts: EngineMemoryFacts) => {
    if (!engine) return;
    const before = readSystemMemory().free;
    try {
      let newContext: number | undefined;
      if (action === "unload") {
        await engine.unload();
      } else {
        newContext = shrunkContextTokens(facts.contextTokens) ?? undefined;
        if (newContext === undefined) return;
        await engine.reload(facts.modelId, newContext);
      }
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const after = readSystemMemory().free;
      logger.info("[memory-warning] action", { action, model: facts.modelId, beforeKb: before, afterKb: after, ...(newContext ? { contextTokens: newContext } : {}) });
      show(describeMemoryAction(action, facts, before, after, newContext));
    } catch (error) {
      logger.warn("[memory-warning] action failed", { action, message: error instanceof Error ? error.message : String(error) });
    }
  };

  const check = () => {
    try {
      const info = readSystemMemory();
      const facts = engine?.loaded() ?? null;
      const warning = tracker.observe({ totalKb: info.total, freeKb: info.free, consumers: consumersFromMetrics(), engine: facts }, Date.now());
      if (!warning) return;
      show(warning, (index) => {
        const action = warning.actions[index];
        if (action && facts) void act(action, facts);
      });
      logger.info(facts ? "[memory-warning] shown engine-offer-shown" : "[memory-warning] shown", { freeKb: info.free, totalKb: info.total, consumers: consumersFromMetrics().length, actions: warning.actions, ...(facts ? { engineModel: facts.modelId, weightsBytes: facts.weightsBytes, kvCacheBytes: facts.kvCacheBytes } : {}) });
      // Acceptance runs cannot click a native notification button; this hook takes the first offered action.
      const auto = process.env.ORVLET_TEST_MEMORY_AUTO_ACTION;
      if (auto && facts && warning.actions[0]) void act(auto === "shrink-context" ? "shrink-context" : warning.actions[0], facts);
    } catch (error) {
      logger.warn("[memory-warning] check failed", { message: error instanceof Error ? error.message : String(error) });
    }
  };

  return {
    start() {
      if (interval === null) interval = setInterval(check, CHECK_INTERVAL_MS);
    },
    dispose() {
      if (interval !== null) clearInterval(interval);
      interval = null;
      retained.clear();
    },
  };
}
