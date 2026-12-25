// Local Host repository wiki jobs (specs/repo-wiki.md, "Host job runner and storage"): walk,
// plan a change-only refresh from the persisted hashes, replace only the planned pages, and
// store the result outside the repo. One job at a time through the pure job reducer; a
// cancelled or failed run writes nothing and leaves the stored wiki intact.
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import {
  generateRepoWiki,
  repoWikiJobReducer,
  type RepoWiki,
  type RepoWikiJobState,
} from "@orvlet/shared/repo-wiki";
import {
  REPO_WIKI_DEFAULT_LANGUAGE,
  REPO_WIKI_LANGUAGE_IDS,
  type RepoWikiGenerateRequest,
  type RepoWikiModelChoice,
  type RepoWikiRunSummary,
  type RepoWikiStaleView,
  type RepoWikiStatusView,
  type RepoWikiWorkspaceRef,
} from "@orvlet/shared/repo-wiki-host";
import { planRepoWikiRefresh } from "@orvlet/shared/repo-wiki-refresh";
import { z } from "zod";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { IRepoWikiService } from "./repoWiki.js";
import {
  generateRepoWikiProse,
  repoWikiProseStateOf,
  type RepoWikiProseModelPort,
} from "./repoWikiProse.js";
import { createRepoWikiStore, type RepoWikiStore, type StoredRepoWiki } from "./repoWikiStore.js";
import { walkRepoWikiFiles } from "./repoWikiWalk.js";

const logger = createServiceLogger("repo-wiki");
const LOCAL_ONLY = "The repository wiki is available for local projects only.";

export class RepoWikiRequestError extends Error {}

const workspaceRefSchema = z.strictObject({
  workspacePath: z.string().min(1),
  workspaceIdentity: z.string().optional(),
});
const generateOptionsSchema = z.strictObject({
  model: z
    .strictObject({
      providerId: z.string().trim().min(1).max(200),
      modelId: z.string().trim().min(1).max(300),
      options: z.strictObject({ reasoningLevel: z.string().min(1).max(60) }).optional(),
    })
    .optional(),
  language: z.enum(REPO_WIKI_LANGUAGE_IDS).optional(),
});

interface RunOptions {
  model?: RepoWikiModelChoice;
  language?: string;
}

/** A carried page needs new prose only when this run explicitly asked for a different model or language. */
function needsReprose(page: RepoWiki["pages"][number], options: RunOptions): boolean {
  if (page.status !== "done" || page.id === "index") return false;
  if (!options.model && !options.language) return false;
  // A factual-only page is re-prosed only for an explicitly chosen model, so the default
  // language on an unchanged tree still makes zero model calls.
  if (!page.prose) return Boolean(options.model);
  if (options.language && (page.prose.language ?? REPO_WIKI_DEFAULT_LANGUAGE) !== options.language)
    return true;
  return Boolean(
    options.model && page.prose.model !== `${options.model.providerId}/${options.model.modelId}`,
  );
}

export interface CreateRepoWikiServiceOptions {
  store?: RepoWikiStore;
  now?: () => number;
  /**
   * The Host's existing model owners for page prose (specs/repo-wiki.md, "Model-written
   * prose"), wired in node.ts. Absent means factual listings only, recorded as unavailable.
   */
  proseModel?: RepoWikiProseModelPort;
  /** Test seam: awaited before each included-candidate file is read during the walk. */
  onFileRead?: (path: string) => Promise<void>;
}

export type RepoWikiServiceImpl = IRepoWikiService & {
  /** Resolves when the current job (if any) has settled; never rejects. */
  whenIdle(): Promise<void>;
};

interface LocalProject {
  workspaceKey: string;
  root: string;
  workspaceIdentity?: string;
}

interface CurrentJob {
  repoId: string;
  controller: AbortController;
  settled: Promise<void>;
}

function isRemote(identity: string | undefined): boolean {
  return Boolean(
    identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)),
  );
}

async function resolveProject(input: RepoWikiWorkspaceRef): Promise<LocalProject> {
  const parsed = workspaceRefSchema.safeParse(input);
  if (!parsed.success || !isAbsolute(parsed.data.workspacePath)) {
    throw new RepoWikiRequestError("A project folder is required.");
  }
  const ref = parsed.data;
  const identity = ref.workspaceIdentity?.trim();
  if (isRemote(identity)) throw new RepoWikiRequestError(LOCAL_ONLY);
  const root = resolve(ref.workspacePath);
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory())
    throw new RepoWikiRequestError(`The project folder does not exist: ${root}`);
  return {
    workspaceKey: identity || ref.workspacePath,
    root,
    ...(identity ? { workspaceIdentity: identity } : {}),
  };
}

export function createRepoWikiService(
  options: CreateRepoWikiServiceOptions = {},
): RepoWikiServiceImpl {
  const store = options.store ?? createRepoWikiStore();
  const now = options.now ?? Date.now;
  let jobState: RepoWikiJobState = {};
  let current: CurrentJob | undefined;

  function apply(action: Parameters<typeof repoWikiJobReducer>[1]) {
    const step = repoWikiJobReducer(jobState, action);
    jobState = step.state;
    return step;
  }

  async function statusView(project: LocalProject): Promise<RepoWikiStatusView> {
    const stored = await store.read(project.workspaceKey);
    // Pages are the truth for prose on disk; the last run explains a factual-only wiki.
    const prose = stored
      ? (repoWikiProseStateOf(stored.wiki.pages) ?? stored.lastRun.prose)
      : undefined;
    return {
      workspaceKey: project.workspaceKey,
      root: project.root,
      running: current?.repoId === project.workspaceKey,
      exists: stored !== undefined,
      ...(stored
        ? {
            builtAt: stored.builtAt,
            totalFiles: stored.wiki.catalog.totalFiles,
            pageIds: stored.wiki.pages.map((page) => page.id),
            lastRun: stored.lastRun,
            ...(prose ? { prose } : {}),
          }
        : {}),
    };
  }

  async function runJob(
    project: LocalProject,
    signal: AbortSignal,
    runOptions: RunOptions = {},
  ): Promise<{ wiki: RepoWiki; summary: RepoWikiRunSummary }> {
    const { files, gitignorePatterns } = await walkRepoWikiFiles(project.root, {
      signal,
      ...(options.onFileRead ? { onFileRead: options.onFileRead } : {}),
    });
    if (signal.aborted) throw new Error("Building the repository wiki was cancelled.");
    const previous: StoredRepoWiki | undefined = await store.read(project.workspaceKey);
    const plan = planRepoWikiRefresh(previous?.hashes ?? {}, files, { gitignorePatterns });
    const summary: RepoWikiRunSummary = {
      rebuildPageIds: plan.rebuildPageIds,
      added: plan.added.length,
      changed: plan.changed.length,
      removed: plan.removed.length,
      unchanged: plan.unchanged.length,
      finishedAt: now(),
      outcome: previous && plan.rebuildPageIds.length === 0 ? "unchanged" : "built",
    };
    const proseRunOptions = {
      ...(runOptions.model ? { requestedModel: runOptions.model } : {}),
      ...(runOptions.language ? { language: runOptions.language } : {}),
    };
    if (summary.outcome === "unchanged") {
      // Zero rebuilds: keep the stored listings and hashes exactly. Without an explicit model or
      // language change that also means zero model calls and the prose record carries over;
      // with one, only the stored pages whose prose differs are re-prosed (listings untouched).
      const reprose = previous!.wiki.pages.filter((page) => needsReprose(page, runOptions));
      if (reprose.length === 0) {
        const carried: RepoWikiRunSummary = {
          ...summary,
          ...(previous!.lastRun.prose ? { prose: previous!.lastRun.prose } : {}),
        };
        await store.write({ ...previous!, lastRun: carried });
        return { wiki: previous!.wiki, summary: carried };
      }
      const proseRun = await generateRepoWikiProse({
        pages: reprose,
        workspacePath: project.root,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
        ...(options.proseModel ? { modelPort: options.proseModel } : {}),
        ...proseRunOptions,
        signal,
        now,
      });
      if (signal.aborted) throw new Error("Building the repository wiki was cancelled.");
      const prosed = new Map(proseRun.pages.map((page) => [page.id, page]));
      const pages = previous!.wiki.pages.map((page) => prosed.get(page.id) ?? page);
      const wiki: RepoWiki = { ...previous!.wiki, pages, staticOnly: !pages.some((page) => page.prose) };
      const reprosed: RepoWikiRunSummary = { ...summary, prose: proseRun.summary };
      await store.write({ ...previous!, wiki, lastRun: reprosed });
      return { wiki, summary: reprosed };
    }
    const fresh = generateRepoWiki(files, { gitignorePatterns });
    const rebuilt = new Set(plan.rebuildPageIds);
    const merged = fresh.pages.map((page) => {
      if (!previous || rebuilt.has(page.id)) return page;
      return previous.wiki.pages.find((candidate) => candidate.id === page.id) ?? page;
    });
    // Prose for pages this job rebuilt, plus carried pages whose prose differs from an
    // explicitly chosen model or language; other carried pages keep their recorded prose, and a
    // rebuilt page that gets no new prose falls back to its fresh factual listing.
    const proseRun = await generateRepoWikiProse({
      pages: merged.filter((page) => rebuilt.has(page.id) || needsReprose(page, runOptions)),
      workspacePath: project.root,
      ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
      ...(options.proseModel ? { modelPort: options.proseModel } : {}),
      ...proseRunOptions,
      signal,
      now,
    });
    summary.prose = proseRun.summary;
    const prosed = new Map(proseRun.pages.map((page) => [page.id, page]));
    const pages = merged.map((page) => prosed.get(page.id) ?? page);
    const wiki: RepoWiki = {
      catalog: plan.nextCatalog,
      pages,
      staticOnly: !pages.some((page) => page.prose),
    };
    if (signal.aborted) throw new Error("Building the repository wiki was cancelled.");
    await store.write({
      workspaceKey: project.workspaceKey,
      root: project.root,
      builtAt: summary.finishedAt,
      hashes: plan.nextHashes,
      wiki,
      lastRun: summary,
    });
    return { wiki, summary };
  }

  async function staleView(project: LocalProject): Promise<RepoWikiStaleView> {
    const stored = await store.read(project.workspaceKey);
    const checkedAt = now();
    if (!stored) {
      return {
        workspaceKey: project.workspaceKey,
        exists: false,
        checkedAt,
        upToDate: false,
        stalePageIds: [],
        added: 0,
        changed: 0,
        removed: 0,
      };
    }
    const { files, gitignorePatterns } = await walkRepoWikiFiles(project.root, {
      signal: new AbortController().signal,
      ...(options.onFileRead ? { onFileRead: options.onFileRead } : {}),
    });
    const plan = planRepoWikiRefresh(stored.hashes, files, { gitignorePatterns });
    // Only pages the stored wiki has can be marked stale; a brand-new group is an addition.
    const storedIds = new Set(stored.wiki.pages.map((page) => page.id));
    const stalePageIds = plan.rebuildPageIds.filter((id) => storedIds.has(id));
    return {
      workspaceKey: project.workspaceKey,
      exists: true,
      checkedAt,
      upToDate: plan.rebuildPageIds.length === 0,
      stalePageIds,
      added: plan.added.length,
      changed: plan.changed.length,
      removed: plan.removed.length,
    };
  }

  return {
    async status(ref) {
      return statusView(await resolveProject(ref));
    },

    async getWiki(ref) {
      const project = await resolveProject(ref);
      const stored = await store.read(project.workspaceKey);
      return stored ? { wiki: stored.wiki } : {};
    },

    async checkStale(ref) {
      return staleView(await resolveProject(ref));
    },

    async generate(request) {
      const { model: rawModel, language: rawLanguage, ...ref } = (request ?? {}) as RepoWikiGenerateRequest;
      const parsed = generateOptionsSchema.safeParse({
        ...(rawModel !== undefined ? { model: rawModel } : {}),
        ...(rawLanguage !== undefined ? { language: rawLanguage } : {}),
      });
      if (!parsed.success)
        throw new RepoWikiRequestError("The wiki model or language choice is not valid.");
      const { model, language } = parsed.data;
      const runOptions: RunOptions = {
        ...(model
          ? {
              model: {
                providerId: model.providerId,
                modelId: model.modelId,
                ...(model.options ? { options: model.options } : {}),
              },
            }
          : {}),
        ...(language ? { language } : {}),
      };
      const project = await resolveProject(ref);
      const stored = await store.read(project.workspaceKey);
      const step = apply({
        kind: stored ? "regenerate" : "start",
        repoId: project.workspaceKey,
      });
      if (!step.ok) {
        throw new RepoWikiRequestError(
          step.reason === "already-running"
            ? "A repository wiki job is already running for this project."
            : "A repository wiki job is already running for another project.",
        );
      }
      const controller = new AbortController();
      let finish!: () => void;
      const settled = new Promise<void>((resolveSettled) => {
        finish = resolveSettled;
      });
      current = { repoId: project.workspaceKey, controller, settled };
      void (async (): Promise<void> => {
        try {
          const { wiki } = await runJob(project, controller.signal, runOptions);
          apply({ kind: "complete", repoId: project.workspaceKey, wiki });
        } catch (error) {
          apply({ kind: "fail", repoId: project.workspaceKey });
          if (!controller.signal.aborted) {
            logger.warn("Repository wiki job failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        } finally {
          if (current?.controller === controller) current = undefined;
          finish();
        }
      })();
      return statusView(project);
    },

    async cancel(ref) {
      const project = await resolveProject(ref);
      if (current?.repoId === project.workspaceKey) current.controller.abort();
      return statusView(project);
    },

    async deleteWiki(ref) {
      const project = await resolveProject(ref);
      const step = apply({ kind: "delete", repoId: project.workspaceKey });
      if (!step.ok) {
        throw new RepoWikiRequestError(
          "A repository wiki job is running for this project; stop it before deleting.",
        );
      }
      await store.remove(project.workspaceKey);
      return statusView(project);
    },

    async whenIdle() {
      await current?.settled;
    },
  };
}
