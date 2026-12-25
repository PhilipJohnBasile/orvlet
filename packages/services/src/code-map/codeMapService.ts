import type { WorktreeParkingUseAdmission } from "@orvlet/shared";
// Local Host implementation of the code map (specs/code-map.md). This service is the single owner of
// code map indexes and index jobs; the renderer and the agent only send requests and read results.
import { stat } from "node:fs/promises";
import { Emitter } from "@orvlet/rpc";
import {
  CODE_MAP_REMOTE_UNSUPPORTED,
  type CodeMapChange,
  type CodeMapStatusView,
  type CodeMapWorkspaceRef,
  type CodeMapQuery,
  type CodeMapQueryResult,
} from "@orvlet/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { resolveKnowledgeWorkspace } from "../knowledge/knowledgeModel.js";
import { createReadTrustGitRunner, type BriefingGitRunner } from "../project-briefing/projectBriefingGit.js";
import type { ICodeMapService } from "./codeMap.js";
import {
  CodeMapRequestError,
  createCodeMapAnswerer,
  embedCodeChunks,
  errorMessage,
  type CachedIndex,
  type CodeMapEmbeddingsAccess,
} from "./codeMapAnswers.js";
import { checkCodeMapFreshness, runCodeMapIndex } from "./codeMapIndexer.js";
import { observeCodeRevision } from "./codeMapRevision.js";
import { buildCodeMapStatusView, type CodeMapJobStatus } from "./codeMapStatusView.js";
import { CODE_MAP_PACKET_FRESHNESS_TIME_MS } from "./codeMapPacket.js";
import { createCodeMapParser, type CodeMapParser } from "./codeMapParser.js";
import { createCodeMapStore, type CodeMapStore } from "./codeMapStore.js";
import { answerNextEditLocations } from "./codeMapNextEdits.js";

export { CodeMapRequestError, embedCodeChunks, type CodeMapEmbeddingsAccess } from "./codeMapAnswers.js";

const logger = createServiceLogger("code-map");
const FRESHNESS_TIMEOUT_MS = 25_000;
const QUERY_TIMEOUT_MS = 60_000;
const PROGRESS_INTERVAL_MS = 250;
/** How long an agent request waits for the refresh before answering from the last built index. */
const AGENT_REFRESH_WAIT_MS = 30_000;

export { CODE_MAP_CONTRIBUTOR_ID } from "./codeMapInstructions.js";
export { createCodeMapWorkspaceInstructionContributor } from "./codeMapInstructions.js";
export const CODE_MAP_NOT_BUILT = "This project has no code map yet. Build it in Settings → Code map.";
export const CODE_MAP_NO_EMBEDDINGS = "No embeddings provider. Choose one in Settings → Knowledge.";

export interface CreateCodeMapServiceOptions {
  parkingAdmission?: WorktreeParkingUseAdmission;
  store?: CodeMapStore;
  embeddings?: CodeMapEmbeddingsAccess;
  /** Git at read trust for revision identity (specs/code-map.md, "Task context packets"); tests replace it. */
  git?: BriefingGitRunner;
  /** Tests replace the Tree-sitter parser. */
  createParser?: () => Promise<CodeMapParser>;
  now?: () => number;
  agentRefreshWaitMs?: number;
}

export type CodeMapServiceImpl = ICodeMapService & {
  /** CodeMap from an agent runtime of `workspace` (its own binding): refreshes, then answers. */
  queryForAgent(request: { workspace: CodeMapWorkspaceRef; query: CodeMapQuery; signal?: AbortSignal }): Promise<CodeMapQueryResult>;
  /** Text for the workspace instructions hook; undefined without a built local code map. */
  composeForAgent(ref: CodeMapWorkspaceRef): Promise<string | undefined>;
  whenIdle(): Promise<void>;
  disposeAll(): void;
};

interface ResolvedProject {
  key: string;
  root: string;
}

type JobStatus = CodeMapJobStatus;

interface Deferred {
  embed: boolean;
  reparse: Set<string>;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface ProjectJobs {
  running?: Promise<void>;
  queued?: Deferred;
  abort?: AbortController;
  generation: number;
}

function deferred(embed: boolean, reparse: ReadonlySet<string>): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  // Callers that do not wait for the job must not see an unhandled rejection.
  promise.catch(() => undefined);
  return { embed, reparse: new Set(reparse), promise, resolve, reject };
}

const NO_REPARSE: ReadonlySet<string> = new Set();

export function createCodeMapService(options: CreateCodeMapServiceOptions = {}): CodeMapServiceImpl {
  const store = options.store ?? createCodeMapStore();
  const now = options.now ?? Date.now;
  const createParser = options.createParser ?? createCodeMapParser;
  const agentRefreshWaitMs = options.agentRefreshWaitMs ?? AGENT_REFRESH_WAIT_MS;
  const git = options.git ?? createReadTrustGitRunner();
  const changes = new Emitter<CodeMapChange>();
  const jobs = new Map<string, ProjectJobs>();
  const statuses = new Map<string, JobStatus>();
  const cache = new Map<string, CachedIndex>();
  const lastProgress = new Map<string, number>();
  const answer = createCodeMapAnswerer({
    ...(options.embeddings ? { embeddings: options.embeddings } : {}),
    packet: {
      freshness: (root, index, signal) =>
        checkCodeMapFreshness(root, index, signal, {
          timeMs: CODE_MAP_PACKET_FRESHNESS_TIME_MS,
          timeMessage: "the stat walk took longer than 10 seconds",
        }),
      revision: (root) => observeCodeRevision(git, root),
      now,
    },
  });
  let disposed = false;

  const fire = (change: CodeMapChange): void => {
    if (disposed) return;
    if (change.kind === "progress") {
      const last = lastProgress.get(change.workspaceKey) ?? 0;
      if (now() - last < PROGRESS_INTERVAL_MS) return;
      lastProgress.set(change.workspaceKey, now());
    }
    changes.fire(change);
  };

  function resolveProject(ref: CodeMapWorkspaceRef | null | undefined): ResolvedProject {
    const workspace = resolveKnowledgeWorkspace(ref ?? null);
    if (!workspace) throw new CodeMapRequestError("Open a project to use the code map.");
    if (workspace.remote) throw new CodeMapRequestError(CODE_MAP_REMOTE_UNSUPPORTED);
    return { key: workspace.key, root: ref!.workspacePath };
  }

  // One owner per project for the native cosine helper, so a rebuilt index (the cache entry is dropped after every write) can reuse or replace the resident corpus.
  const cosineOwners = new Map<string, object>();
  function cosineOwnerFor(key: string): object {
    let owner = cosineOwners.get(key);
    if (!owner) {
      owner = {};
      cosineOwners.set(key, owner);
    }
    return owner;
  }

  async function loadIndex(key: string): Promise<CachedIndex | undefined> {
    const modified = await store.modifiedAt(key);
    if (modified === undefined) {
      cache.delete(key);
      return undefined;
    }
    const cached = cache.get(key);
    if (cached && cached.mtimeMs === modified) return cached;
    const read = await store.read(key);
    if (!read) {
      cache.delete(key);
      return undefined;
    }
    const entry: CachedIndex = { mtimeMs: read.mtimeMs, index: read.index, cosineOwner: cosineOwnerFor(key) };
    cache.set(key, entry);
    return entry;
  }

  function projectJobs(key: string): ProjectJobs {
    let entry = jobs.get(key);
    if (!entry) {
      entry = { generation: 0 };
      jobs.set(key, entry);
    }
    return entry;
  }

  async function execute(
    project: ResolvedProject,
    embed: boolean,
    reparse: ReadonlySet<string>,
    generation: number,
    abort: AbortController,
  ): Promise<void> {
    const { key, root } = project;
    statuses.set(key, { state: "building" });
    fire({ workspaceKey: key, kind: "progress" });
    const info = await stat(root).catch(() => undefined);
    if (!info?.isDirectory()) throw new CodeMapRequestError(`The project folder ${root} does not exist.`);
    const previous = (await loadIndex(key))?.index;
    const revision = await observeCodeRevision(git, root);
    const next = await runCodeMapIndex({
      workspaceKey: key,
      root,
      previous,
      parser: createParser,
      signal: abort.signal,
      now,
      revision,
      ...(reparse.size > 0 ? { reparse } : {}),
      onProgress: (processedFiles, totalFiles) => {
        // A deleted code map (new generation) never shows the old job's progress again.
        if (jobs.get(key)?.generation !== generation) return;
        statuses.set(key, { state: "building", progress: { processedFiles, totalFiles } });
        fire({ workspaceKey: key, kind: "progress" });
      },
    });
    if (embed) {
      const embedder = await options.embeddings?.current().catch((error: unknown) => {
        next.embeddingError = errorMessage(error);
        return undefined;
      });
      if (!embedder && !next.embeddingError) next.embeddingError = CODE_MAP_NO_EMBEDDINGS;
      if (embedder) {
        const failure = await embedCodeChunks(next.chunks, embedder, abort.signal);
        if (failure) next.embeddingError = failure;
      }
    } else if (previous?.embeddingError) {
      next.embeddingError = previous.embeddingError;
    }
    if (jobs.get(key)?.generation !== generation || abort.signal.aborted) return;
    await store.write(next);
    cache.delete(key);
    statuses.set(key, { state: "built" });
    fire({ workspaceKey: key, kind: "updated" });
  }

  function start(project: ResolvedProject, embed: boolean, reparse: ReadonlySet<string>): Promise<void> {
    const entry = projectJobs(project.key);
    const abort = new AbortController();
    entry.abort = abort;
    const generation = entry.generation;
    const run = (async () => {
      let permit: import("@orvlet/shared").WorktreeParkingUsePermit | undefined;
      try {
        permit = await options.parkingAdmission?.acquireUse({ workspacePath: project.root, workspaceIdentity: project.key });
        await execute(project, embed, reparse, generation, abort);
      } catch (error) {
        if (jobs.get(project.key)?.generation === generation && !disposed) {
          statuses.set(project.key, { state: "failed", error: errorMessage(error) });
          fire({ workspaceKey: project.key, kind: "updated" });
        }
        logger.warn("Code map build failed", { error: errorMessage(error) });
        throw error;
      } finally {
        permit?.release();
        entry.running = undefined;
        entry.abort = undefined;
        const queued = entry.queued;
        if (queued && !disposed) {
          entry.queued = undefined;
          entry.running = start(project, queued.embed, queued.reparse);
          entry.running.then(queued.resolve, queued.reject);
        } else if (queued) {
          queued.reject(new Error("Orvlet is shutting down."));
        }
      }
    })();
    run.catch(() => undefined);
    entry.running = run;
    return run;
  }

  /** Resolves when a run that started after this request completes. */
  function schedule(project: ResolvedProject, embed: boolean, reparse: ReadonlySet<string> = NO_REPARSE): Promise<void> {
    if (disposed) return Promise.reject(new Error("Orvlet is shutting down."));
    const entry = projectJobs(project.key);
    if (!entry.running) {
      statuses.set(project.key, { state: "queued" });
      fire({ workspaceKey: project.key, kind: "progress" });
      return start(project, embed, reparse);
    }
    if (!entry.queued) entry.queued = deferred(embed, reparse);
    else {
      entry.queued.embed ||= embed;
      for (const path of reparse) entry.queued.reparse.add(path);
    }
    return entry.queued.promise;
  }

  async function statusView(project: ResolvedProject): Promise<CodeMapStatusView> {
    return buildCodeMapStatusView(
      {
        loadIndex: (key) => loadIndex(key),
        jobFor: (key) => statuses.get(key),
        embeddingIdentity: async () => options.embeddings?.identity().catch(() => undefined),
      },
      project,
    );
  }

  async function builtIndex(project: ResolvedProject): Promise<CachedIndex> {
    const entry = await loadIndex(project.key);
    if (!entry) throw new CodeMapRequestError(CODE_MAP_NOT_BUILT);
    return entry;
  }

  return {
    onDidChange: changes.event,

    async status(request) {
      const workspace = resolveKnowledgeWorkspace(request?.workspace ?? null);
      if (workspace?.remote) {
        return {
          workspaceKey: workspace.key,
          root: request.workspace.workspacePath,
          supported: false,
          unsupportedReason: CODE_MAP_REMOTE_UNSUPPORTED,
          state: "not-built",
          fileCount: 0,
          definitionCount: 0,
          referenceCount: 0,
          chunkCount: 0,
          languages: {},
          skipped: [],
          skippedCount: 0,
          limitReached: false,
          embedding: { configured: false, currentVectors: 0 },
        };
      }
      return statusView(resolveProject(request?.workspace));
    },

    async build(request) {
      const project = resolveProject(request?.workspace);
      void schedule(project, false);
      return statusView(project);
    },

    async buildEmbeddings(request) {
      const project = resolveProject(request?.workspace);
      if (!(await options.embeddings?.identity().catch(() => undefined))) throw new CodeMapRequestError(CODE_MAP_NO_EMBEDDINGS);
      void schedule(project, true);
      return statusView(project);
    },

    async checkFreshness(request) {
      const project = resolveProject(request?.workspace);
      const entry = await loadIndex(project.key);
      const counts = await checkCodeMapFreshness(project.root, entry?.index, AbortSignal.timeout(FRESHNESS_TIMEOUT_MS));
      return { ...counts, checkedAt: now() };
    },

    async deleteIndex(request) {
      const project = resolveProject(request?.workspace);
      const entry = projectJobs(project.key);
      entry.generation += 1;
      entry.abort?.abort(new Error("The code map was deleted."));
      entry.queued?.reject(new Error("The code map was deleted."));
      entry.queued = undefined;
      await store.remove(project.key);
      cache.delete(project.key);
      statuses.delete(project.key);
      fire({ workspaceKey: project.key, kind: "deleted" });
    },

    async query(request) {
      const project = resolveProject(request?.workspace);
      return answer(await builtIndex(project), request.query, undefined, AbortSignal.timeout(QUERY_TIMEOUT_MS));
    },

    nextEditLocations: (raw) => answerNextEditLocations(raw, async (key) => (await loadIndex(key))?.index),

    async queryForAgent(request) {
      const project = resolveProject(request.workspace);
      // An incremental refresh parses only changed files; a long first build keeps running in the
      // background while the agent gets the last built index (or is told to try again).
      const refreshed = async (reparse: ReadonlySet<string>): Promise<{ note?: string; outcome: "done" | "waiting" | { error: unknown } }> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const refresh = schedule(project, false, reparse).then(
          () => "done" as const,
          (error: unknown) => ({ error }),
        );
        const outcome = await Promise.race([
          refresh,
          new Promise<"waiting">((resolve) => {
            timer = setTimeout(() => resolve("waiting"), agentRefreshWaitMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (outcome === "waiting") return { outcome, note: "The code map is still being refreshed; results may be out of date." };
        if (outcome !== "done") return { outcome, note: `Refreshing the code map failed (${errorMessage(outcome.error)}); results come from the last built map.` };
        return { outcome };
      };
      const { note, outcome } = await refreshed(NO_REPARSE);
      const entry = await loadIndex(project.key);
      if (!entry) {
        const progress = statuses.get(project.key)?.progress;
        if (outcome === "waiting") {
          throw new CodeMapRequestError(
            `The code map of this project is being built${progress ? ` (${progress.processedFiles} of ${progress.totalFiles} files)` : ""}. Try again shortly.`,
          );
        }
        throw new CodeMapRequestError(outcome === "done" ? CODE_MAP_NOT_BUILT : errorMessage((outcome as { error: unknown }).error));
      }
      const result = await answer(entry, request.query, note, request.signal);
      // A packet that found files whose content changed with the same size and mtime (which the
      // incremental run cannot see) re-parses exactly those files once and answers again; if they
      // are still stale afterwards, the packet says so instead of guessing.
      const stale = result.packet?.staleFiles;
      if (request.query.action === "packet" && stale && stale.length > 0 && outcome === "done") {
        const again = await refreshed(new Set(stale));
        const latest = await loadIndex(project.key);
        if (again.outcome === "done" && latest) return answer(latest, request.query, note, request.signal);
      }
      return result;
    },

    async composeForAgent(ref) {
      const workspace = resolveKnowledgeWorkspace(ref);
      if (!workspace || workspace.remote) return undefined;
      if ((await store.modifiedAt(workspace.key)) === undefined) return undefined;
      return (
        "A code map of this project is available: call CodeMap with action map (PageRank-ranked repository map within a token budget; " +
        "pass focusFiles and focusSymbols from the conversation), symbols (fuzzy lookup), outline, slice (enclosing scopes of a line), " +
        "dependencies (calls, callers, imports), architecture (Mermaid diagram), search (exact, keyword and semantic code search), " +
        "topics (files grouped by meaning when embeddings exist) or packet (a revision-bound, budgeted context packet for a task: " +
        "pass task, focusFiles, focusSymbols and diagnostics)."
      );
    },

    async whenIdle() {
      for (;;) {
        const running = [...jobs.values()].map((entry) => entry.running).filter(Boolean) as Promise<void>[];
        if (running.length === 0) return;
        await Promise.allSettled(running);
      }
    },

    disposeAll() {
      disposed = true;
      for (const entry of jobs.values()) {
        entry.generation += 1;
        entry.abort?.abort(new Error("Orvlet is shutting down."));
        entry.queued?.reject(new Error("Orvlet is shutting down."));
        entry.queued = undefined;
      }
      changes.dispose();
    },
  };
}

