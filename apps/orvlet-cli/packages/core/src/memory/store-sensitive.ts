// Sensitive-topic admission and notices for the file memory store (row 1765,
// specs/memory-sensitive-topics.md). Pure functions over the memory state.
import { MemoryStoreError } from "./store-guards.js";
import { classifySensitive, describeSensitiveCategories, type SensitiveCategory } from "./sensitive.js";
import { SENSITIVE_NOTICE_LIMIT, type MemoryState } from "./state.js";

/**
 * The sensitive categories a memory text touches (rules plus the writer's own declaration). A
 * sensitive memory is refused unless the user turned on "Include sensitive topics" for the project.
 */
export function admitSensitiveMemory(
  state: Pick<MemoryState, "includeSensitive">,
  name: string,
  text: string,
  declared: readonly string[] = [],
): SensitiveCategory[] {
  const categories = classifySensitive(text, declared);
  if (categories.length > 0 && !state.includeSensitive) {
    throw new MemoryStoreError(
      `"${name}" was not saved: it concerns ${describeSensitiveCategories(categories)}, a sensitive topic. Memory skips sensitive topics unless the user turns on Include sensitive topics in Settings > Memory. Do not retry; if the user asked to remember it, tell them it was not saved.`,
    );
  }
  return categories;
}

/** Adds the reviewable notice of a sensitive save (one per memory, the latest wins, bounded). */
export function addSensitiveNotice(state: MemoryState, name: string, categories: readonly SensitiveCategory[], at: number): void {
  state.sensitiveNotices = state.sensitiveNotices.filter((notice) => notice.name !== name);
  state.sensitiveNotices.push({
    id: [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
    name,
    categories: [...categories],
    at,
    reviewed: false,
  });
  if (state.sensitiveNotices.length > SENSITIVE_NOTICE_LIMIT) {
    state.sensitiveNotices.splice(0, state.sensitiveNotices.length - SENSITIVE_NOTICE_LIMIT);
  }
}
