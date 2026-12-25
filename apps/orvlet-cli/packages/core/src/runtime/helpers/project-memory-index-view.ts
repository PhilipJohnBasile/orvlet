// The `MEMORY.md` content a request carries (specs/memory-review-corrections.md): the file store's
// records and exclusions decide which index lines stay, which get a time label and which a
// contradiction note. Reading the state strictly makes an unreadable state file fail closed.

import { checkReviewFeedbackMemories } from "../../memory/review-feedback-checks.js";
import type { FileSystemPort } from "@orvlet/contracts";

import { annotateMemoryIndex, buildMemoryView } from "../../memory/memory-views.js";
import { FileMemoryStore } from "../../memory/store.js";

export async function buildProjectMemoryIndexView(
  fileSystem: FileSystemPort,
  memoryRoot: string,
  content: string,
  nowMs: number,
  timeZone?: string,
): Promise<string> {
  const store = new FileMemoryStore({ fileSystem, rootDir: memoryRoot });
  const [records, state] = await Promise.all([store.list(), store.readState()]);
  const checks = await checkReviewFeedbackMemories(records, fileSystem);
  return annotateMemoryIndex(content, buildMemoryView(records, state.exclusions, checks), { nowMs, ...(timeZone ? { timeZone } : {}) });
}
