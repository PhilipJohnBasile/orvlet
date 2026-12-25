/**
 * Repository Wiki Host protocol (specs/repo-wiki.md, "Host job runner and storage"): the
 * request/view shapes the Local Host service exchanges over RPC. Pure types only.
 */
import type { RepoWiki } from "./repo-wiki.js";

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
  /** Language id the prose was requested in (absent on records before the language choice). */
  language?: string;
  /** Whether the prose model's provider is local (false only for an explicitly chosen cloud model). */
  modelLocal?: boolean;
  /** True when the user chose the model for this run instead of the current local selection. */
  requested?: boolean;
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

/**
 * Output languages for model-written prose (specs/repo-wiki.md, "Per-run model and language").
 * The interface stays English; this only names the language the model is asked to write in.
 */
export const REPO_WIKI_LANGUAGES = [
  { id: "en", label: "English" },
  { id: "es", label: "Spanish" },
  { id: "fr", label: "French" },
  { id: "de", label: "German" },
  { id: "it", label: "Italian" },
  { id: "pt", label: "Portuguese" },
  { id: "ja", label: "Japanese" },
  { id: "ko", label: "Korean" },
  { id: "zh", label: "Chinese (Simplified)" },
] as const;
export type RepoWikiLanguageId = (typeof REPO_WIKI_LANGUAGES)[number]["id"];
export const REPO_WIKI_DEFAULT_LANGUAGE: RepoWikiLanguageId = "en";
export const REPO_WIKI_LANGUAGE_IDS = REPO_WIKI_LANGUAGES.map((language) => language.id) as [
  RepoWikiLanguageId,
  ...RepoWikiLanguageId[],
];

export function repoWikiLanguageLabel(id: string | undefined): string {
  return REPO_WIKI_LANGUAGES.find((language) => language.id === id)?.label ?? "English";
}

/** A model the user chose for one run; absent means the current local model selection. */
export interface RepoWikiModelChoice {
  providerId: string;
  modelId: string;
  options?: { reasoningLevel: string };
}

/** `generate` request: the workspace plus this run's optional model and prose language. */
export interface RepoWikiGenerateRequest extends RepoWikiWorkspaceRef {
  model?: RepoWikiModelChoice;
  language?: RepoWikiLanguageId;
}

/**
 * Which stored pages are out of date against the project's current files (`checkStale`): an
 * explicit, read-only walk + plan; nothing is built, written, or sent to a model.
 */
export interface RepoWikiStaleView {
  workspaceKey: string;
  exists: boolean;
  checkedAt: number;
  upToDate: boolean;
  /** Stored page ids a refresh would rebuild (sorted). */
  stalePageIds: string[];
  added: number;
  changed: number;
  removed: number;
}
