// Prompt processing progress a server streams before its answer (the Orvlet Engine's llama.cpp-style
// `prompt_progress` chunks), for the conversation's waiting row (specs/provider-neutral-models.md
// "Waiting for the first token"). Display only.

export interface PromptProgress {
  processed: number;
  total: number;
  cached: number;
}

/** The progress a raw stream chunk carries, or undefined; malformed values are ignored. */
export function readPromptProgress(rawValue: unknown): PromptProgress | undefined {
  if (rawValue === null || typeof rawValue !== "object") return undefined;
  const progress = (rawValue as { prompt_progress?: unknown }).prompt_progress;
  if (progress === null || typeof progress !== "object") return undefined;
  const { processed, total, cache } = progress as { processed?: unknown; total?: unknown; cache?: unknown };
  const count = (value: unknown) =>
    typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
  const done = count(processed), all = count(total);
  if (done === undefined || all === undefined || all === 0 || done > all) return undefined;
  const cached = count(cache) ?? 0;
  return { processed: done, total: all, cached: Math.min(cached, all) };
}

/** At most one report every `intervalMs`, plus the first and the complete one. */
export function createPromptProgressThrottle(intervalMs = 250): (progress: PromptProgress, now: number) => boolean {
  let last: number | undefined;
  return (progress, now) => {
    if (last !== undefined && progress.processed < progress.total && now - last < intervalMs) return false;
    last = now;
    return true;
  };
}
