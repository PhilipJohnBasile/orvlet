// Local Host side of graph memory (specs/graph-memory.md, row 2958): the project's typed graph lives in one private
// JSON file under the data root. Ingestion reads git, the workspace files and symbols, and the project's task index;
// each of those facts is written by the `system` writer, so it is verified and carries source, revision and time.
// A fact recorded through the model path is stored `verified: false` no matter what it asks for.
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { GraphMemory } from "@orvlet/shared/graph-memory";
import {
  commitNodeId, fileNodeId, graphView, ingestWorkspaceSnapshot, languageOf, parseGraphMemorySnapshot, projectNodeId,
  scanSymbols, type GraphView, type IngestionSummary, type WorkspaceSnapshot,
} from "@orvlet/shared/graph-memory-ingest";
import {
  contextEfficiencySuite, livePullRequestSuite, regressionSuite, soulEvaluationSuite, storageScaleSuite,
  type PullRequestSnapshot, type SuiteReport,
} from "@orvlet/shared/graph-memory-evals";
import { runGuardedGit } from "../git/providers/gitCommandProvider.js";
import { createJsonFileStore } from "../terminal/workbench/jsonFileStore.js";
import type { GraphMemoryBenchmarkReport, GraphMemoryTarget, IGraphMemoryService, RecordedFactKind } from "./graphMemoryContract.js";

const execFileAsync = promisify(execFile);
const MAX_FILES = 300;
const MAX_SYMBOLS = 500;
const MAX_SOURCE_BYTES = 256 * 1024;
const SKIP_DIRS = new Set([".git", ".orvlet", "node_modules", ".build", "dist", "out", "coverage", ".next", ".venv", "venv", "scratch", "target"]);
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go", ".swift"]);

export interface GraphMemoryTask {
  taskId: string;
  title: string;
  status?: string;
  updatedAt?: number | string | null;
}

interface StoredGraph {
  version: 1;
  updatedAt: string;
  projectId: string;
  currentSha: string | null;
  graph: ReturnType<GraphMemory["snapshot"]>;
}

function parseStored(value: unknown): StoredGraph | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<StoredGraph>;
  if (candidate.version !== 1 || typeof candidate.projectId !== "string" || typeof candidate.updatedAt !== "string") return null;
  const graph = parseGraphMemorySnapshot(candidate.graph);
  return graph ? { version: 1, updatedAt: candidate.updatedAt, projectId: candidate.projectId, currentSha: candidate.currentSha ?? null, graph } : null;
}

export function graphStoragePath(dataRoot: string, target: GraphMemoryTarget): string {
  const key = target.workspaceIdentity?.trim() || resolve(target.workspacePath);
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 16);
  const slug = basename(resolve(target.workspacePath)).toLowerCase().replace(/[^a-z0-9._-]+/gu, "-").slice(0, 40) || "project";
  return join(dataRoot, "graph-memory", `${slug}-${digest}.json`);
}

async function git(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    // Ingestion only reads the repository, so it runs hardened at `read` (specs/git-hardening.md).
    const result = await runGuardedGit(cwd, args, { trust: "read", timeoutMs: 5_000, maxOutputBytes: 1_048_576 });
    if (result.exitCode !== 0 || result.abnormal) return null;
    return result.stdout.trim() || null;
  } catch {
    return null;
  }
}

interface ScannedFile { path: string; bytes: number; symbols: { name: string; kind: "function" | "class" | "constant" | "interface" | "type"; line: number }[] }

async function scanWorkspace(root: string): Promise<ScannedFile[]> {
  const files: ScannedFile[] = [];
  async function walk(directory: string, depth: number): Promise<void> {
    if (files.length >= MAX_FILES || depth > 12) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (files.length >= MAX_FILES) return;
      if (entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(path, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      let info;
      try {
        info = await stat(path);
      } catch {
        continue;
      }
      const relative = path.slice(root.length + 1);
      const extension = relative.slice(relative.lastIndexOf(".")).toLowerCase();
      const symbols: ScannedFile["symbols"] = [];
      if (SOURCE_EXTENSIONS.has(extension) && info.size <= MAX_SOURCE_BYTES) {
        try {
          const text = await readFile(path, "utf8");
          symbols.push(...scanSymbols(text, Math.min(50, MAX_SYMBOLS)).map((symbol) => ({ name: symbol.name, kind: symbol.kind, line: symbol.line })));
        } catch {
          // A file that cannot be read is still a file; only its symbols are absent.
        }
      }
      files.push({ path: relative, bytes: info.size, symbols });
    }
  }
  await walk(root, 0);
  files.sort((left, right) => left.path.localeCompare(right.path));
  return files;
}

interface GitHubPullRequest { title: string; state: string; head: { sha: string }; mergeable_state?: string }
interface GitHubCheckRun { name: string; status?: string; conclusion?: string | null; html_url?: string }
interface GitHubStatus { context: string; state?: string; target_url?: string }
interface GitHubReview { state: string }

/**
 * Read one public pull request without credentials when `gh` is not logged in. This is the same read-only data the
 * `gh pr view` suite uses; the report names the source so a receipt never hides which path ran.
 */
async function publicPullRequest(repo: string, number: number): Promise<PullRequestSnapshot> {
  const get = async <T>(path: string): Promise<T> => {
    const response = await fetch(`https://api.github.com${path}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "Orvlet-graph-memory-evals" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`GitHub ${path}: HTTP ${response.status}`);
    return (await response.json()) as T;
  };
  const pr = await get<GitHubPullRequest>(`/repos/${repo}/pulls/${number}`);
  const [checks, statuses, reviews] = await Promise.all([
    get<{ check_runs?: GitHubCheckRun[] }>(`/repos/${repo}/commits/${pr.head.sha}/check-runs?per_page=100`).catch(() => ({ check_runs: [] })),
    get<{ statuses?: GitHubStatus[] }>(`/repos/${repo}/commits/${pr.head.sha}/status`).catch(() => ({ statuses: [] })),
    get<GitHubReview[]>(`/repos/${repo}/pulls/${number}/reviews?per_page=100`).catch(() => []),
  ]);
  const rollup = [
    ...(checks.check_runs ?? []).map((run) => ({ name: run.name, workflowName: run.name, status: run.status?.toUpperCase(), conclusion: run.conclusion?.toUpperCase() ?? undefined, detailsUrl: run.html_url })),
    ...(statuses.statuses ?? []).map((status) => ({ name: status.context, workflowName: status.context, status: "COMPLETED", conclusion: status.state?.toUpperCase(), detailsUrl: status.target_url })),
  ];
  return {
    number, title: pr.title, headRefOid: pr.head.sha, state: pr.state.toUpperCase(),
    mergeStateStatus: pr.mergeable_state?.toUpperCase(), statusCheckRollup: rollup,
    reviewDecision: reviews.some((review) => review.state === "APPROVED") ? "APPROVED" : null,
  };
}

export function createGraphMemoryService(options: {
  dataRoot: string;
  listTasks: (target: GraphMemoryTarget) => Promise<readonly GraphMemoryTask[]>;
  now?: () => string;
  ghBin?: string;
  logger?: { warn(message: string, details?: Record<string, unknown>): void };
}): IGraphMemoryService & { whenIdle(): Promise<void> } {
  const now = options.now ?? (() => new Date().toISOString());
  const stores = new Map<string, ReturnType<typeof createJsonFileStore<StoredGraph>>>();
  const pending = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>): Promise<T> => {
    pending.add(work);
    void work.then(() => pending.delete(work), () => pending.delete(work));
    return work;
  };
  const storeFor = (target: GraphMemoryTarget) => {
    const path = graphStoragePath(options.dataRoot, target);
    let store = stores.get(path);
    if (!store) {
      store = createJsonFileStore<StoredGraph>({
        path,
        empty: () => ({ version: 1, updatedAt: now(), projectId: "", currentSha: null, graph: new GraphMemory().snapshot() }),
        parse: parseStored,
        onWarning: (message, details) => options.logger?.warn(message, details),
      });
      stores.set(path, store);
    }
    return store;
  };

  const projectIdFor = (target: GraphMemoryTarget) => createHash("sha256")
    .update(target.workspaceIdentity?.trim() || resolve(target.workspacePath))
    .digest("hex").slice(0, 16);

  async function readStored(target: GraphMemoryTarget): Promise<StoredGraph | null> {
    const stored = await storeFor(target).read();
    return stored.projectId ? stored : null;
  }

  return {
    async getGraph(target) {
      const stored = await track(readStored(target));
      if (!stored) return null;
      const graph = GraphMemory.restore(stored.graph);
      return graphView(stored.projectId, stored.updatedAt, stored.currentSha, graph);
    },

    async ingestWorkspace(target) {
      return await track((async () => {
        const root = resolve(target.workspacePath);
        const projectId = projectIdFor(target);
        const [topLevel, branch, commit, subject, remote, scanned, tasks] = await Promise.all([
          git(root, ["rev-parse", "--show-toplevel"]),
          git(root, ["branch", "--show-current"]),
          git(root, ["rev-parse", "HEAD"]),
          git(root, ["log", "-1", "--pretty=%s"]),
          git(root, ["remote", "get-url", "origin"]),
          scanWorkspace(root),
          options.listTasks(target).catch((error: unknown) => {
            options.logger?.warn("Graph memory could not read the project's tasks", { error: error instanceof Error ? error.message : String(error) });
            return [];
          }),
        ]);
        const snapshot: WorkspaceSnapshot = {
          project: { id: projectId, label: target.label?.trim() || basename(topLevel ?? root) || "Project" },
          repository: { path: topLevel ?? root, remote },
          branch, commit, commitSubject: subject, observedAt: now(),
          files: scanned.map((file) => ({ path: file.path, bytes: file.bytes, language: languageOf(file.path) })),
          symbols: scanned.flatMap((file) => file.symbols.map((symbol) => ({ name: symbol.name, kind: symbol.kind, file: file.path, line: symbol.line }))).slice(0, MAX_SYMBOLS),
          tasks: tasks.slice(0, 20).map((task) => ({
            id: task.taskId, title: task.title, status: task.status ?? "unknown",
            updatedAt: task.updatedAt === null || task.updatedAt === undefined ? null : String(task.updatedAt),
          })),
          decisions: [],
        };
        const stored = await storeFor(target).update((current) => {
          const graph = GraphMemory.restore(current.graph);
          const summary = ingestWorkspaceSnapshot(graph, snapshot);
          return {
            next: { version: 1, updatedAt: now(), projectId, currentSha: summary.currentSha, graph: graph.snapshot() },
            result: { graph, summary },
          };
        });
        return { view: graphView(projectId, now(), stored.summary.currentSha, stored.graph), summary: stored.summary };
      })());
    },

    async recordFact({ target, kind, label, data }) {
      return await track((async () => {
        const trimmed = label.trim();
        if (!trimmed) throw new Error("A recorded fact needs a label");
        const stored = await storeFor(target).update((current) => {
          const projectId = current.projectId || projectIdFor(target);
          const graph = GraphMemory.restore(current.graph);
          const prefix = kind === "Claim" ? "claim" : kind === "Decision" ? "decision" : "memory";
          const id = `${prefix}:${randomUUID()}`;
          const node = graph.upsertNode(id, kind as RecordedFactKind, trimmed, { ...data, recordedAt: now() }, {
            writer: "model", verified: true, source: "model:graph-memory", sourceSha: current.currentSha ?? "workspace",
            confidence: 0.5,
          });
          const project = graph.getNode(projectNodeId(projectId));
          if (project && kind === "Decision") graph.link(project.id, "HAS_DECISION", node.id, {}, { writer: "model", source: "model:graph-memory" });
          return {
            next: { ...current, updatedAt: now(), projectId, graph: graph.snapshot() },
            result: { node, graph, projectId, currentSha: current.currentSha },
          };
        });
        return {
          view: graphView(stored.projectId, now(), stored.currentSha, stored.graph),
          nodeId: stored.node.id,
          verified: false as const,
          downgraded: stored.node.downgraded,
        };
      })());
    },

    async forgetFact({ target, id, allowVerified }) {
      return await track((async () => {
        const stored = await readStored(target);
        if (!stored) return { removed: false, view: null };
        const graph = GraphMemory.restore(stored.graph);
        const result = graph.forget(id, { allowVerified });
        if (!result.deleted) return { removed: false, view: graphView(stored.projectId, stored.updatedAt, stored.currentSha, graph) };
        const next = { ...stored, updatedAt: now(), graph: graph.snapshot() };
        await storeFor(target).update(() => ({ next, result: next }));
        return { removed: true, view: graphView(stored.projectId, next.updatedAt, stored.currentSha, graph) };
      })());
    },

    async runBenchmarks({ repo, pr }) {
      const suites: SuiteReport[] = [regressionSuite(), storageScaleSuite(1500), contextEfficiencySuite(0.9), soulEvaluationSuite()];
      const skipped: string[] = [];
      let livePullRequest: GraphMemoryBenchmarkReport["livePullRequest"] = null;
      if (repo?.trim() && pr && Number.isInteger(pr) && pr > 0) {
        const target = repo.trim();
        let snapshot: PullRequestSnapshot | null = null;
        let source: "gh" | "public-rest" = "gh";
        try {
          const { stdout } = await execFileAsync(options.ghBin ?? "gh", ["pr", "view", String(pr), "--repo", target, "--json", "number,title,headRefOid,state,mergeStateStatus,statusCheckRollup,reviewDecision"], { timeout: 30_000, maxBuffer: 4_194_304, encoding: "utf8" });
          snapshot = JSON.parse(stdout) as PullRequestSnapshot;
        } catch (error) {
          options.logger?.warn("Graph memory benchmarks could not read the pull request with gh; trying the public API", { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
        }
        if (!snapshot) {
          try {
            snapshot = await publicPullRequest(target, pr);
            source = "public-rest";
          } catch (error) {
            skipped.push(`live_pull_request (${error instanceof Error ? error.message.slice(0, 160) : String(error)})`);
          }
        }
        if (snapshot) {
          suites.push(livePullRequestSuite(target, snapshot, "0".repeat(40)));
          livePullRequest = { repo: target, pr, source };
        }
      } else {
        skipped.push("live_pull_request (needs a repository and pull request number)");
      }
      const report: GraphMemoryBenchmarkReport = { when: now(), passed: suites.every((suite) => suite.passed), skipped, suites, livePullRequest };
      await track((async () => {
        const store = createJsonFileStore<GraphMemoryBenchmarkReport>({
          path: join(options.dataRoot, "graph-memory", "benchmarks-latest.json"),
          empty: () => report,
          parse: (value) => (value && typeof value === "object" && Array.isArray((value as { suites?: unknown }).suites) ? (value as GraphMemoryBenchmarkReport) : null),
          onWarning: (message, details) => options.logger?.warn(message, details),
        });
        await store.update(() => ({ next: report, result: undefined }));
      })());
      return report;
    },

    async lastBenchmarks() {
      try {
        const text = await readFile(join(options.dataRoot, "graph-memory", "benchmarks-latest.json"), "utf8");
        const value = JSON.parse(text) as GraphMemoryBenchmarkReport;
        return Array.isArray(value.suites) ? value : null;
      } catch {
        return null;
      }
    },

    async whenIdle() {
      while (pending.size > 0) await Promise.allSettled(pending);
    },
  };
}

export { IGraphMemoryService } from "./graphMemoryContract.js";
export { commitNodeId, fileNodeId, type GraphView, type IngestionSummary, type RecordedFactKind };
