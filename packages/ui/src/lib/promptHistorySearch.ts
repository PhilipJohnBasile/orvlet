// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Prompt-history search model (specs/composer-v508-draft-history-quote-paste.md, "Prompt-history
// search", row 2062): fuzzy ranking with highlighted characters, scopes and the project grouping of
// worktrees. Pure; the storage readers and the composer plugin call it.
export type PromptHistoryScope = "chat" | "workspace" | "project" | "everywhere";

export const PROMPT_HISTORY_SCOPES: readonly PromptHistoryScope[] = ["chat", "workspace", "project", "everywhere"];

export interface PromptHistoryHit {
  text: string;
  /** Workspace path of the project the prompt was sent from. */
  workspacePath: string;
  /** The task (chat) it was sent to, when known. */
  taskId?: string;
  /** When it was sent (milliseconds); absent for entries saved before times were kept. */
  sentAt?: number;
  /** "run" for prompts sent from this window in this run, "saved" for the stored history. */
  source: "run" | "saved";
}

export interface RankedPromptHistoryHit extends PromptHistoryHit {
  score: number;
  /** Character indices of the text that matched the query, ascending. */
  indices: number[];
}

const MAX_TEXT_FOR_MATCH = 4000;
const MATCH = 10;
const CONSECUTIVE = 15;
const WORD_START = 10;
const GAP = 1;

function isWordStart(text: string, index: number): boolean {
  if (index === 0) return true;
  const previous = text[index - 1]!;
  const current = text[index]!;
  if (!/[a-z0-9]/i.test(previous)) return true;
  return previous === previous.toLowerCase() && previous !== previous.toUpperCase() && current !== current.toLowerCase();
}

/**
 * Fuzzy subsequence match of `query` in `text` (case-insensitive, whitespace in the query ignored).
 * Consecutive characters and word starts score higher; the best alignment is returned.
 */
export function fuzzyMatch(query: string, text: string): { score: number; indices: number[] } | null {
  const compact = query.replace(/\s+/g, "");
  const needle = compact.toLowerCase();
  if (!needle) return { score: 0, indices: [] };
  const haystack = text.slice(0, MAX_TEXT_FOR_MATCH);
  const lower = haystack.toLowerCase();
  const n = needle.length;
  const m = lower.length;
  if (n > m) return null;
  const NEG = Number.NEGATIVE_INFINITY;
  // best[i][j]: best score with needle[i] matched at text index j; from[i][j]: the previous match index.
  const best: number[][] = Array.from({ length: n }, () => Array.from({ length: m }, () => NEG));
  const from: number[][] = Array.from({ length: n }, () => Array.from({ length: m }, () => -1));
  for (let i = 0; i < n; i += 1) {
    // Best of best[i-1][k] + k * GAP over k <= j - 2: a gap candidate is that minus (j - 1) * GAP.
    let gapBest = NEG;
    let gapIndex = -1;
    for (let j = 0; j < m; j += 1) {
      if (i > 0 && j >= 2) {
        const value = best[i - 1]![j - 2]!;
        if (value !== NEG && value + (j - 2) * GAP > gapBest) {
          gapBest = value + (j - 2) * GAP;
          gapIndex = j - 2;
        }
      }
      if (lower[j] !== needle[i]) continue;
      const base = MATCH + (isWordStart(haystack, j) ? WORD_START : 0) + (haystack[j] === compact[i] ? 1 : 0);
      if (i === 0) {
        best[i]![j] = base - j * 0.01;
        continue;
      }
      let value = NEG;
      let previous = -1;
      const adjacent = j > 0 ? best[i - 1]![j - 1]! : NEG;
      if (adjacent !== NEG) {
        value = adjacent + base + CONSECUTIVE;
        previous = j - 1;
      }
      if (gapIndex >= 0) {
        const gapValue = gapBest - (j - 1) * GAP + base;
        if (gapValue > value) {
          value = gapValue;
          previous = gapIndex;
        }
      }
      if (value !== NEG) {
        best[i]![j] = value;
        from[i]![j] = previous;
      }
    }
  }
  let endScore = NEG;
  let endIndex = -1;
  for (let j = 0; j < m; j += 1) {
    const value = best[n - 1]![j]!;
    if (value > endScore) {
      endScore = value;
      endIndex = j;
    }
  }
  if (endIndex < 0) return null;
  const indices = Array.from({ length: n }, () => 0);
  let cursor = endIndex;
  for (let i = n - 1; i >= 0; i -= 1) {
    indices[i] = cursor;
    cursor = from[i]![cursor]!;
  }
  return { score: endScore, indices };
}

/** Matching characters grouped into runs, for highlighting. */
export function highlightRuns(text: string, indices: readonly number[]): Array<{ text: string; match: boolean }> {
  const matched = new Set(indices);
  const runs: Array<{ text: string; match: boolean }> = [];
  for (let index = 0; index < text.length; index += 1) {
    const match = matched.has(index);
    const last = runs.at(-1);
    if (last && last.match === match) last.text += text[index];
    else runs.push({ text: text[index]!, match });
  }
  return runs;
}

export interface PromptHistoryScopeContext {
  workspacePath: string;
  taskId?: string | null;
  /** Workspace paths of the current project (the checkout and its managed worktrees). */
  projectWorkspacePaths: ReadonlySet<string>;
}

export function promptHistoryHitInScope(
  hit: Pick<PromptHistoryHit, "workspacePath" | "taskId">,
  scope: PromptHistoryScope,
  context: PromptHistoryScopeContext,
): boolean {
  switch (scope) {
    case "chat":
      return Boolean(context.taskId) && hit.taskId === context.taskId && hit.workspacePath === context.workspacePath;
    case "workspace":
      return hit.workspacePath === context.workspacePath;
    case "project":
      return context.projectWorkspacePaths.has(hit.workspacePath);
    case "everywhere":
      return true;
  }
}

/**
 * Filters `hits` (already ordered: this run's prompts first, then saved ones, newest first) by scope
 * and query. With a query the order is the fuzzy score, ties keeping the given order; without one the
 * given order. Equal texts of one chat appear once.
 */
export function rankPromptHistory(
  hitsInput: readonly PromptHistoryHit[],
  query: string,
  scope: PromptHistoryScope,
  context: PromptHistoryScopeContext,
  limit = 50,
): RankedPromptHistoryHit[] {
  let hits: readonly PromptHistoryHit[] = hitsInput;
  // A prompt sent as the first message of a new chat is recorded this run before its chat has an id; the
  // saved record of the same prompt names the chat, so the run entry takes that id.
  const savedChatByText = new Map<string, string>();
  for (const hit of hits) {
    if (hit.source === "saved" && hit.taskId) savedChatByText.set(`${hit.workspacePath}\u0000${hit.text}`, hit.taskId);
  }
  hits = hits.map((hit) => {
    if (hit.source !== "run" || hit.taskId) return hit;
    const taskId = savedChatByText.get(`${hit.workspacePath}\u0000${hit.text}`);
    return taskId ? { ...hit, taskId } : hit;
  });
  const seen = new Set<string>();
  const seenWithChat = new Set<string>();
  const ranked: Array<RankedPromptHistoryHit & { order: number }> = [];
  hits.forEach((hit, order) => {
    if (!promptHistoryHitInScope(hit, scope, context)) return;
    const dedupeKey = `${hit.workspacePath}\u0000${hit.taskId ?? ""}\u0000${hit.text}`;
    const textKey = `${hit.workspacePath}\u0000${hit.text}`;
    const chatKey = hit.taskId ? `chat\u0000${hit.taskId}\u0000${hit.text}` : "";
    // A saved record repeats a prompt already listed from this run when the chat or the workspace is the same.
    if (seen.has(dedupeKey)) return;
    if (hit.source === "saved" && (seenWithChat.has(textKey) || (chatKey && seenWithChat.has(chatKey)))) return;
    const match = fuzzyMatch(query, hit.text);
    if (!match) return;
    seen.add(dedupeKey);
    if (hit.source === "run") {
      seenWithChat.add(textKey);
      if (chatKey) seenWithChat.add(chatKey);
    }
    ranked.push({ ...hit, score: match.score, indices: match.indices, order });
  });
  if (query.trim()) ranked.sort((left, right) => right.score - left.score || left.order - right.order);
  return ranked.slice(0, limit).map(({ order: _order, ...hit }) => hit);
}

/** The checkout `workspacePath` belongs to and its worktrees: the paths of "Project" scope. */
export function resolveProjectWorkspacePaths(
  workspacePath: string,
  worktreeInfoByPath: Readonly<Record<string, { parentWorkspacePath: string } | null | undefined>>,
): Set<string> {
  const root = worktreeInfoByPath[workspacePath]?.parentWorkspacePath ?? workspacePath;
  const paths = new Set<string>([root, workspacePath]);
  for (const [path, info] of Object.entries(worktreeInfoByPath)) {
    if (info?.parentWorkspacePath === root) paths.add(path);
  }
  return paths;
}
