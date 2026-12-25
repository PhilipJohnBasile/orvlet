// Applying a consolidation plan to the file memory store (specs/agent-memory.md, "Consolidation"):
// merges near-duplicates into the kept memory, archives the others and faded episodic memories,
// and records the pass. Every step goes through the store, so it stays inside the memory folder.

import { isEmptyConsolidationPlan, mergeMemoryBodies, type MemoryConsolidationPlan } from "./consolidation.js";
import { summariseMergedBody } from "./value.js";
import type { MemoryValueIndex } from "./value-index-port.js";
import type { MemoryRecord } from "./record.js";
import type { FileMemoryStore } from "./store.js";

const AUTO_CONSOLIDATION_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface MemoryConsolidationOptions {
  /** The Host's value cache; absent keeps the previous full-scan decision. */
  valueIndex?: MemoryValueIndex;
}

export interface MemoryConsolidationResult {
  plan: MemoryConsolidationPlan;
  merged: Array<{ keep: string; archived: string[] }>;
  archivedDecayed: string[];
  archivedExpired: string[];
}

/** Applies the current consolidation plan: merges near-duplicates and archives decayed episodic memories. */
export async function consolidateMemoryStore(
  store: FileMemoryStore,
  options: MemoryConsolidationOptions = {},
): Promise<MemoryConsolidationResult> {
  const { records, plan } = await store.plan(options);
  const byName = new Map(records.map((record) => [record.name, record]));
  const merged: MemoryConsolidationResult["merged"] = [];
  for (const group of plan.merges) {
    const keep = byName.get(group.keep);
    const others = group.merge.map((name) => byName.get(name)).filter((record): record is MemoryRecord => !!record);
    if (!keep || others.length === 0) continue;
    const salience = Math.max(keep.salience, ...others.map((record) => record.salience));
    // Source traces let deletion and task exclusions find the merged lines later
    // (specs/memory-review-corrections.md, "Record additions").
    const traces = new Map(keep.mergedFrom.map((trace) => [trace.name, trace]));
    for (const other of others) {
      traces.set(other.name, {
        name: other.name,
        ...(other.originSessionId ? { task: other.originSessionId } : {}),
        at: new Date(other.updatedAtMs).toISOString().slice(0, 10),
      });
      for (const nested of other.mergedFrom) if (!traces.has(nested.name)) traces.set(nested.name, nested);
    }
    await store.edit(keep.name, {
      body: summariseMergedBody(mergeMemoryBodies(keep, others)),
      ...(salience !== keep.salience ? { salience } : {}),
      mergedFrom: [...traces.values()],
    });
    const archived: string[] = [];
    for (const other of others) archived.push(await store.archive(other.name, "merge"));
    await store.appendLog({ at: store.now(), action: "merge", names: [keep.name, ...others.map((record) => record.name)] });
    merged.push({ keep: keep.name, archived });
  }
  const archivedDecayed: string[] = [];
  for (const name of plan.decayed) {
    if (!byName.has(name)) continue;
    archivedDecayed.push(await store.archive(name, "archive-decayed"));
  }
  if (archivedDecayed.length > 0) {
    await store.appendLog({ at: store.now(), action: "archive-decayed", names: plan.decayed });
  }
  const archivedExpired: string[] = [];
  for (const name of plan.expired) {
    if (!byName.has(name)) continue;
    archivedExpired.push(await store.archive(name, "expire"));
  }
  if (archivedExpired.length > 0) {
    await store.appendLog({ at: store.now(), action: "expire", names: plan.expired });
  }
  await store.updateState((state) => {
    state.lastConsolidatedAt = store.now();
  });
  // The cache follows the archives so the next read cannot name a note that is gone.
  if (options.valueIndex) await store.plan(options);
  return { plan, merged, archivedDecayed, archivedExpired };
}

/** Runs the consolidation when the last pass is older than a day; returns undefined when it did not run. */
export async function consolidateMemoryStoreIfDue(
  store: FileMemoryStore,
  options: MemoryConsolidationOptions = {},
): Promise<MemoryConsolidationResult | undefined> {
  const state = await store.readState();
  if (state.lastConsolidatedAt !== undefined && store.now() - state.lastConsolidatedAt < AUTO_CONSOLIDATION_INTERVAL_MS) {
    return undefined;
  }
  const { plan } = await store.plan(options);
  if (isEmptyConsolidationPlan(plan)) {
    await store.updateState((next) => {
      next.lastConsolidatedAt = store.now();
    });
    return { plan, merged: [], archivedDecayed: [], archivedExpired: [] };
  }
  return consolidateMemoryStore(store, options);
}
