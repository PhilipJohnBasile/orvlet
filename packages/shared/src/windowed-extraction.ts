/** Resumable windowed document-to-records extraction with batched generation (row 2743). */
export interface ExtractionCheckpoint { nextWindow: number; records: { source: string; record: string }[]; yieldBySource: Record<string, number> }
export interface Window { source: string; text: string }

export function splitWindows(source: string, text: string, size: number, overlap = 0): Window[] {
  const out: Window[] = [];
  const step = Math.max(1, size - overlap);
  for (let at = 0; at < text.length; at += step) {
    out.push({ source, text: text.slice(at, at + size) });
    if (at + size >= text.length) break;
  }
  return out;
}

export async function runExtraction(input: {
  windows: Window[];
  batchSize: number;
  generate: (batch: Window[]) => Promise<string[][]>;
  checkpoint?: ExtractionCheckpoint;
  save: (checkpoint: ExtractionCheckpoint) => void | Promise<void>;
  /** Test hook: stop after this many batches in this call. */
  stopAfterBatches?: number;
}): Promise<{ checkpoint: ExtractionCheckpoint; complete: boolean }> {
  const state: ExtractionCheckpoint = input.checkpoint
    ? { nextWindow: input.checkpoint.nextWindow, records: [...input.checkpoint.records], yieldBySource: { ...input.checkpoint.yieldBySource } }
    : { nextWindow: 0, records: [], yieldBySource: {} };
  let batches = 0;
  while (state.nextWindow < input.windows.length) {
    if (input.stopAfterBatches !== undefined && batches >= input.stopAfterBatches) return { checkpoint: state, complete: false };
    const batch = input.windows.slice(state.nextWindow, state.nextWindow + input.batchSize);
    const results = await input.generate(batch);
    batch.forEach((window, i) => {
      for (const record of results[i] ?? []) {
        state.records.push({ source: window.source, record });
        state.yieldBySource[window.source] = (state.yieldBySource[window.source] ?? 0) + 1;
      }
      state.yieldBySource[window.source] ??= 0;
    });
    state.nextWindow += batch.length;
    batches += 1;
    await input.save(state);
  }
  return { checkpoint: state, complete: true };
}
