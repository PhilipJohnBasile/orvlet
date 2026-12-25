/** Repository Wiki job state machine and runner views (specs/repo-wiki.md, row 1619). Pure. */
import type { RepoWiki } from "./repo-wiki.js";

// ---- One job per repo (pure state machine; persistence belongs to a later Host slice) ----

export interface RepoWikiJobState {
  runningRepoId?: string;
  wiki?: RepoWiki;
  repoId?: string;
}

export type RepoWikiJobAction =
  | { kind: "start"; repoId: string }
  | { kind: "regenerate"; repoId: string }
  | { kind: "complete"; repoId: string; wiki: RepoWiki }
  | { kind: "fail"; repoId: string }
  | { kind: "delete"; repoId: string };

export function repoWikiJobReducer(
  state: RepoWikiJobState,
  action: RepoWikiJobAction,
): { state: RepoWikiJobState; ok: boolean; reason?: string } {
  switch (action.kind) {
    case "start":
    case "regenerate":
      if (state.runningRepoId === action.repoId)
        return { state, ok: false, reason: "already-running" };
      if (state.runningRepoId) return { state, ok: false, reason: "another-repo-running" };
      return { state: { ...state, runningRepoId: action.repoId }, ok: true };
    case "complete":
      if (state.runningRepoId !== action.repoId) return { state, ok: false, reason: "not-running" };
      return { state: { repoId: action.repoId, wiki: action.wiki }, ok: true };
    case "fail":
      if (state.runningRepoId !== action.repoId) return { state, ok: false, reason: "not-running" };
      return {
        state: { repoId: state.repoId, ...(state.wiki ? { wiki: state.wiki } : {}) },
        ok: true,
      };
    case "delete":
      if (state.runningRepoId === action.repoId)
        return { state, ok: false, reason: "already-running" };
      return { state: state.repoId === action.repoId ? {} : state, ok: true };
  }
}

// ---- Host protocol (specs/repo-wiki.md, "Host job runner and storage") ----

export interface RepoWikiWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

/** What model-written prose did in one run / what the stored wiki carries (specs/repo-wiki.md). */
export interface RepoWikiProseRunSummary {
  outcome: "generated" | "partial" | "unavailable" | "failed";
  /** Page ids that carry prose from this state (empty when unavailable/failed). */
  pageIds: string[];
  /** `providerId/modelId` that wrote the prose, when any page has prose. */
  model?: string;
  generatedAt?: number;
  /** Why no (or not all) prose was written, in user-readable English. */
  detail?: string;
}

/** What one finished Host run did; persisted with the wiki so a restart still reports it. */
export interface RepoWikiRunSummary {
  rebuildPageIds: string[];
  added: number;
  changed: number;
  removed: number;
  unchanged: number;
  finishedAt: number;
  outcome: "built" | "unchanged";
  prose?: RepoWikiProseRunSummary;
}

export interface RepoWikiStatusView {
  workspaceKey: string;
  root: string;
  running: boolean;
  exists: boolean;
  builtAt?: number;
  totalFiles?: number;
  pageIds?: string[];
  lastRun?: RepoWikiRunSummary;
  /** The stored wiki's prose state (derived from its pages, else the last run's record). */
  prose?: RepoWikiProseRunSummary;
}

export interface RepoWikiDocumentView {
  wiki?: RepoWiki;
}
