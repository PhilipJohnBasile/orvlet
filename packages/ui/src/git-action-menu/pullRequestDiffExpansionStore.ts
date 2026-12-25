// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Renderer-local persistent PR diff file-expansion state (row #3404,
// specs/council-cpu-workbench-differentiators.md). Keyed strictly by workspace identity and PR.
import { createStore } from "zustand/vanilla";

const MAX_EXPANDED_FILES_PER_PR = 500;

export function pullRequestDiffExpansionKey(
  workspacePath: string,
  workspaceIdentity: string | undefined,
  number: number,
  pullRequestUrl?: string,
): string {
  return (
    "orvlet.pr-diff-expanded.v1." +
    JSON.stringify([workspaceIdentity?.trim() || workspacePath, pullRequestUrl || workspacePath, number])
  );
}

export function createPullRequestDiffExpansionStore(
  storage: () => Storage = () => window.localStorage,
) {
  const state = createStore<Record<string, readonly string[]>>(() => ({}));
  const hydrated = new Set<string>();

  function hydrate(key: string): readonly string[] {
    if (hydrated.has(key)) return state.getState()[key] ?? [];
    hydrated.add(key);
    try {
      const raw = storage().getItem(key);
      if (!raw) return state.getState()[key] ?? [];
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      const cleaned = Array.from(
        new Set(parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)),
      ).slice(0, MAX_EXPANDED_FILES_PER_PR);
      state.setState({ [key]: cleaned });
      return cleaned;
    } catch {
      return [];
    }
  }

  function setExpanded(key: string, filePath: string, expanded: boolean): void {
    const normalized = filePath.trim();
    if (!normalized) return;
    const current = hydrate(key);
    const nextSet = new Set(current);
    if (expanded) nextSet.add(normalized);
    else nextSet.delete(normalized);
    const next = Array.from(nextSet).slice(0, MAX_EXPANDED_FILES_PER_PR);
    state.setState({ [key]: next });
    try {
      if (next.length === 0) storage().removeItem(key);
      else storage().setItem(key, JSON.stringify(next));
    } catch {
      /* Keep expansion state in memory if browser storage is unavailable. */
    }
  }

  function isExpanded(key: string, filePath: string): boolean {
    return hydrate(key).includes(filePath.trim());
  }

  function pruneToFiles(key: string, presentPaths: readonly string[]): void {
    const current = hydrate(key);
    if (current.length === 0) return;
    const present = new Set(presentPaths);
    const retained = current.filter((path) => present.has(path));
    if (retained.length === current.length) return;
    state.setState({ [key]: retained });
    try {
      if (retained.length === 0) storage().removeItem(key);
      else storage().setItem(key, JSON.stringify(retained));
    } catch {
      /* Ignore storage failure. */
    }
  }

  return { state, hydrate, setExpanded, isExpanded, pruneToFiles };
}

export const pullRequestDiffExpansionStore = createPullRequestDiffExpansionStore();
