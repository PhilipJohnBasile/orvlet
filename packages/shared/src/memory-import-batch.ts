// Resumable batch memory import (row 2520, specs/memory-import-batches.md). Pure: the caller supplies the save
// function and persists the JSON-safe state (e.g. to disk) after every batch via `onCheckpoint`.

export type MemoryImportItemStatus = "pending" | "saved" | "failed";

export interface MemoryImportItemState {
  readonly id: string;
  readonly text: string;
  status: MemoryImportItemStatus;
  attempts: number;
  error?: string;
}

export interface MemoryImportJobState {
  readonly version: 1;
  readonly batchSize: number;
  readonly maxAttempts: number;
  items: MemoryImportItemState[];
}

export type MemoryImportView = "empty" | "building" | "running" | "done" | "needs-retry";

export const MEMORY_IMPORT_BATCH_SIZE = 25;
export const MEMORY_IMPORT_MAX_ATTEMPTS = 3;

export function createMemoryImportJob(
  texts: readonly string[],
  options: { batchSize?: number; maxAttempts?: number } = {},
): MemoryImportJobState {
  return {
    version: 1,
    batchSize: Math.max(1, Math.floor(options.batchSize ?? MEMORY_IMPORT_BATCH_SIZE)),
    maxAttempts: Math.max(1, Math.floor(options.maxAttempts ?? MEMORY_IMPORT_MAX_ATTEMPTS)),
    items: texts.map((text, i) => ({ id: `m${i}`, text, status: "pending" as const, attempts: 0 })),
  };
}

/** Parse persisted state; anything malformed yields undefined. Interrupted work simply stays "pending". */
export function parseMemoryImportJob(raw: string): MemoryImportJobState | undefined {
  try {
    const v = JSON.parse(raw) as MemoryImportJobState;
    if (v?.version !== 1 || !Array.isArray(v.items)) return undefined;
    for (const it of v.items) {
      if (typeof it?.id !== "string" || typeof it.text !== "string" || !["pending", "saved", "failed"].includes(it.status)) return undefined;
    }
    return v;
  } catch {
    return undefined;
  }
}

export function memoryImportView(job: MemoryImportJobState | undefined, building = false): MemoryImportView {
  if (building) return "building";
  if (!job || job.items.length === 0) return "empty";
  if (job.items.some((i) => i.status === "pending")) return "running";
  return job.items.some((i) => i.status === "failed") ? "needs-retry" : "done";
}

export function memoryImportProgress(job: MemoryImportJobState): { saved: number; failed: number; pending: number; total: number } {
  const c = { saved: 0, failed: 0, pending: 0, total: job.items.length };
  for (const i of job.items) c[i.status === "saved" ? "saved" : i.status === "failed" ? "failed" : "pending"]++;
  return c;
}

/** Re-queue one failed item (or all failed items when no id) for another attempt. */
export function retryMemoryImportItems(job: MemoryImportJobState, id?: string): number {
  let n = 0;
  for (const i of job.items) {
    if (i.status === "failed" && (id === undefined || i.id === id)) {
      i.status = "pending";
      i.attempts = 0;
      delete i.error;
      n++;
    }
  }
  return n;
}

/**
 * Process pending items in batches. Each item is attempted up to maxAttempts within the run; a still-failing item is
 * marked failed and the job continues. State is checkpointed after every batch, so an interrupted run resumes
 * from the remaining pending items (saved items are never saved again).
 */
export async function runMemoryImportJob(
  job: MemoryImportJobState,
  save: (text: string, id: string) => Promise<void>,
  options: { onCheckpoint?: (job: MemoryImportJobState) => Promise<void> | void; signal?: { aborted: boolean } } = {},
): Promise<MemoryImportJobState> {
  for (;;) {
    if (options.signal?.aborted) break;
    const batch = job.items.filter((i) => i.status === "pending").slice(0, job.batchSize);
    if (batch.length === 0) break;
    for (const item of batch) {
      while (item.status === "pending") {
        item.attempts++;
        try {
          await save(item.text, item.id);
          item.status = "saved";
          delete item.error;
        } catch (e) {
          item.error = e instanceof Error ? e.message : String(e);
          if (item.attempts >= job.maxAttempts) item.status = "failed";
        }
      }
    }
    await options.onCheckpoint?.(job);
  }
  return job;
}
