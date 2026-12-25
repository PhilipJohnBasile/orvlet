// Critical-memory warning (specs/memory-pressure-warning.md, row 2773). Pure: decides from one system memory
// reading and the biggest consumers whether to warn, and keeps a per-episode cooldown so a long squeeze warns once.
export interface MemoryConsumer {
  name: string;
  bytes: number;
}

/** What the on-device engine's own memory ledger says it holds (row 2780). */
export interface EngineMemoryFacts {
  modelId: string;
  modelName: string;
  weightsBytes: number;
  kvCacheBytes: number;
  contextTokens: number;
}

export interface MemoryReading {
  /** Kilobytes, as Electron's `process.getSystemMemoryInfo()` reports them. */
  totalKb: number;
  freeKb: number;
  consumers: readonly MemoryConsumer[];
  /** The loaded engine model, when the engine runs one; the warning then offers to unload it or shrink its context. */
  engine?: EngineMemoryFacts | null;
}

export interface MemoryWarning {
  title: string;
  body: string;
  /** Actions the notification offers, in order; empty without a loaded engine model. */
  actions: readonly ("unload" | "shrink-context")[];
}

/** The smallest context a "shrink" offers; below it the model is better unloaded. */
export const MIN_SHRUNK_CONTEXT_TOKENS = 2048;

/** Half the loaded context (rounded down to 1024), or null when that would drop below the minimum. */
export function shrunkContextTokens(contextTokens: number): number | null {
  const half = Math.floor(contextTokens / 2 / 1024) * 1024;
  return half >= MIN_SHRUNK_CONTEXT_TOKENS ? half : null;
}

/** Critical when less than this share of memory is free, or less than 1 GiB. */
export const MEMORY_CRITICAL_FREE_FRACTION = 0.08;
export const MEMORY_CRITICAL_FREE_KB = 1024 * 1024;
/** The squeeze counts as over again once free memory is back above this share. */
export const MEMORY_RECOVERED_FREE_FRACTION = 0.15;
/** A warning that was shown is not repeated inside one episode before this long. */
export const MEMORY_WARNING_COOLDOWN_MS = 30 * 60_000;

export function isMemoryCritical(reading: Pick<MemoryReading, "totalKb" | "freeKb">): boolean {
  if (!(reading.totalKb > 0)) return false;
  return reading.freeKb / reading.totalKb < MEMORY_CRITICAL_FREE_FRACTION || reading.freeKb < MEMORY_CRITICAL_FREE_KB;
}

function formatBytes(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? `${gib.toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

export function describeMemoryWarning(reading: MemoryReading): MemoryWarning {
  const freeGb = (reading.freeKb * 1024) / 1024 ** 3;
  const top = [...reading.consumers].sort((a, b) => b.bytes - a.bytes).slice(0, 3);
  const biggest = top.length > 0 ? ` Biggest: ${top.map((item) => `${item.name} ${formatBytes(item.bytes)}`).join(", ")}.` : "";
  const engine = reading.engine ?? null;
  const engineLine = engine
    ? ` The on-device engine holds ${engine.modelName || engine.modelId} (${formatBytes(engine.weightsBytes)} weights, ${formatBytes(engine.kvCacheBytes)} context cache).`
    : "";
  const actions: ("unload" | "shrink-context")[] = [];
  if (engine) {
    actions.push("unload");
    if (shrunkContextTokens(engine.contextTokens) !== null) actions.push("shrink-context");
  }
  return {
    title: "Memory is running low",
    body: `Only ${freeGb.toFixed(1)} GB of memory is free.${biggest}${engineLine} Close tasks you are not using, unload a model on the Local models page, or quit and reopen Orvlet; your tasks resume.`,
    actions,
  };
}

/** The follow-up shown after an action: the free memory measured before and after on this Mac. */
export function describeMemoryAction(
  action: "unload" | "shrink-context",
  engine: EngineMemoryFacts,
  beforeFreeKb: number,
  afterFreeKb: number,
  newContextTokens?: number,
): MemoryWarning {
  const gb = (kb: number) => ((kb * 1024) / 1024 ** 3).toFixed(1);
  const name = engine.modelName || engine.modelId;
  const what =
    action === "unload"
      ? `Unloaded ${name}.`
      : `Reloaded ${name} with a ${newContextTokens ?? engine.contextTokens}-token context (was ${engine.contextTokens}).`;
  return {
    title: action === "unload" ? "Model unloaded" : "Context window shrunk",
    body: `${what} Free memory measured on this Mac: ${gb(beforeFreeKb)} GB before, ${gb(afterFreeKb)} GB after.`,
    actions: [],
  };
}

export interface MemoryPressureTracker {
  observe(reading: MemoryReading, now: number): MemoryWarning | null;
}

export function createMemoryPressureTracker(): MemoryPressureTracker {
  let inEpisode = false;
  let lastWarnedAt = Number.NEGATIVE_INFINITY;
  return {
    observe(reading, now) {
      if (!(reading.totalKb > 0)) return null;
      if (inEpisode && reading.freeKb / reading.totalKb > MEMORY_RECOVERED_FREE_FRACTION) {
        inEpisode = false;
        return null;
      }
      if (!isMemoryCritical(reading)) return null;
      if (inEpisode && now - lastWarnedAt < MEMORY_WARNING_COOLDOWN_MS) return null;
      inEpisode = true;
      lastWarnedAt = now;
      return describeMemoryWarning(reading);
    },
  };
}
