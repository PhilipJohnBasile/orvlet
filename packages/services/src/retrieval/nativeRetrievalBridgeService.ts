// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/** Pure-CPU Native Rust Retrieval Bridge & Holdout Evaluator (specs/council-r3-native-macos-floor-and-rust-retrieval.md, #3328, #3329). */
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { resolveWorkspaceKey, type TraceId } from "@orvlet/shared";
import { MIN_BLIND_HOLDOUT_POST_CUTOFF_CASES, MIN_BLIND_HOLDOUT_UNSEEN_REPOS, scanRankerSourceForBenchmarkLookup, type BenchmarkLookupMatch } from "@orvlet/shared/claim-capsule";
import { packContext, RecentEdits, type LocalizedFile } from "@orvlet/shared/fim-context-packer";
import { formatFim, neutralizeControls, type Family, type Layout } from "@orvlet/shared/fim-dialect-matrix";
import { createServiceDescriptor } from "#src/descriptors.js";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";

export const TIER1_FIM_P95_BUDGET_MS = 5, TIER2_LOCATOR_P95_BUDGET_MS = 50;
export const TIER2_INDEX_SCHEMA_VERSION = "orvlet_tier2_fts5_v1";
export const TIER1_MIN_LIFT_POINTS = 2.0, TIER2_MIN_MRR_LIFT_POINTS = 5.0, TIER2_MIN_PRECISION_AT_5 = 0.6;

const DARWIN_SYSTEM_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);
const RESERVED_FIM_SENTINELS = Object.freeze([
  "\0", "<|file_sep|>", "<|repo_name|>", "<|fim_prefix|>", "<|fim_suffix|>", "<|fim_middle|>",
  "<fim_prefix>", "<fim_suffix>", "<fim_middle>", "<[fim-prefix]>", "<[fim-suffix]>", "<[fim-middle]>",
  "<｜fim▁begin｜>", "<｜fim▁hole｜>", "<｜fim▁end｜>", "<think>", "</think>", "<tool_call>", "</tool_call>",
]);

export type RetrievalRefusalCode = "repo_local_index_poisoning_refused" | "stale_index_schema_refused" | "tier2_anchor0_slot_forbidden" | "invalid_retrieval_input";
export class NativeRetrievalError extends Error {
  readonly code: RetrievalRefusalCode;
  constructor(code: RetrievalRefusalCode, message: string) { super(`${code}: ${message}`); this.name = "NativeRetrievalError"; this.code = code; }
}

export interface RetrievalWorkspaceScope { readonly workspacePath: string; readonly workspaceIdentity?: string; readonly remoteSessionId?: string }
export interface Tier2LocateHit { readonly path: string; readonly score: number; readonly graphScore: number; readonly matchedSymbols: readonly string[] }
export interface Tier1FimAdapter {
  createHandle(params: { readonly ownerKey: string; readonly targetPath: string; readonly importAnchor: string }): Promise<string>;
  updateHandle(handleId: string, changes: Readonly<Record<string, LocalizedFile | null>>): Promise<void>;
  queryHandle(handleId: string, params: { readonly prefix: string; readonly suffix: string; readonly maxSiblings: number }): Promise<readonly LocalizedFile[]>;
  releaseHandle(handleId: string): Promise<void>;
}
export interface Tier2LocatorAdapter {
  locate(params: { readonly ownerKey: string; readonly resolvedIndexPath: string; readonly query: string; readonly limit: number; readonly mode: "hybrid_graph" | "bm25_symbol_baseline" }): Promise<{ readonly hits: readonly Tier2LocateHit[]; readonly elapsedMs?: number }>;
}
export interface AssembleTier1FimRequest extends RetrievalWorkspaceScope {
  readonly targetPath: string; readonly anchor: string; readonly query: string; readonly prefix?: string; readonly suffix?: string;
  readonly importAnchor?: string; readonly siblingUpdates?: Readonly<Record<string, LocalizedFile | null>>;
  readonly tokenBudget?: number; readonly maxSiblings?: number; readonly dialectFamily?: Family; readonly fimMode?: "PSM" | "SPM";
  readonly extraControls?: readonly string[]; readonly countTokens?: (text: string) => number; readonly traceId?: TraceId;
}
export interface AssembleTier1FimResponse {
  readonly workspaceKey: string; readonly ownerKey: string; readonly handleId: string; readonly handleReused: boolean;
  readonly anchor0Context: string; readonly anchor0ByteLength: number; readonly assembledPrompt: string | null; readonly layout: Layout | null;
  readonly siblingPaths: readonly string[]; readonly assemblyMs: number; readonly p50Ms: number; readonly p95Ms: number; readonly withinLatencyBudget: boolean;
}
export interface Tier2LocateRequest extends RetrievalWorkspaceScope {
  readonly indexPath: string; readonly query: string; readonly limit?: number; readonly mode?: "hybrid_graph" | "bm25_symbol_baseline";
  readonly schemaVersion?: string; readonly destinationSlot?: "agent_context" | "fim_anchor0"; readonly traceId?: TraceId;
}
export interface Tier2LocateResponse {
  readonly workspaceKey: string; readonly ownerKey: string; readonly resolvedIndexPath: string; readonly mode: "hybrid_graph" | "bm25_symbol_baseline";
  readonly hits: readonly Tier2LocateHit[]; readonly elapsedMs: number; readonly withinLatencyBudget: boolean;
}
export interface Tier2HoldoutCase { readonly caseId: string; readonly repoId: string; readonly relevantPaths: readonly string[]; readonly hybridRankedPaths: readonly string[]; readonly baselineRankedPaths: readonly string[] }
export interface Tier2HoldoutReport {
  readonly caseCount: number; readonly unseenRepoCount: number; readonly candidateMrr: number; readonly baselineMrr: number;
  readonly mrrLift: number; readonly mrrLiftPoints: number; readonly mrrCi95Lower: number; readonly mrrCi95Upper: number;
  readonly candidatePrecisionAt5: number; readonly baselinePrecisionAt5: number; readonly candidateRawPrecisionAt5: number;
  readonly benchmarkLookupMatches: readonly BenchmarkLookupMatch[];
  readonly gates: { readonly passesMrrLiftGate: boolean; readonly passesPrecisionAt5Gate: boolean; readonly passesBootstrapSignificance: boolean; readonly passesAntiGoodhart: boolean; readonly passesBlindHoldoutSize: boolean };
  readonly promoted: boolean;
}
export interface Tier1HoldoutCase { readonly caseId: string; readonly repoId: string; readonly candidateScore: number; readonly baselineScore: number; readonly ffiLatencyMs?: number; readonly kvPrefixHit?: boolean }
export interface Tier1HoldoutReport {
  readonly caseCount: number; readonly candidateMean: number; readonly baselineMean: number; readonly liftPoints: number;
  readonly ci95Lower: number; readonly ci95Upper: number; readonly p95LatencyMs: number | null; readonly kvPrefixHitRate: number | null;
  readonly gates: { readonly passesLiftGate: boolean; readonly passesBootstrapSignificance: boolean; readonly passesLatencyGate: boolean; readonly passesKvReuseGate: boolean };
  readonly promoted: boolean;
}
export interface INativeRetrievalBridgeService {
  recordRecentEdit(scope: RetrievalWorkspaceScope, hunk: string): Promise<void>;
  assembleTier1FimContext(request: AssembleTier1FimRequest): Promise<AssembleTier1FimResponse>;
  verifyTier2IndexPath(params: RetrievalWorkspaceScope & { readonly indexPath: string; readonly schemaVersion?: string }): Promise<string>;
  locateTier2AgentTargets(request: Tier2LocateRequest): Promise<Tier2LocateResponse>;
  evaluateTier2Holdout(input: { readonly cases: readonly Tier2HoldoutCase[]; readonly rankerSources?: Readonly<Record<string, string>>; readonly enforceBlindHoldoutMinimums?: boolean; readonly seed?: number }): Promise<Tier2HoldoutReport>;
  evaluateTier1Holdout(input: { readonly cases: readonly Tier1HoldoutCase[]; readonly seed?: number }): Promise<Tier1HoldoutReport>;
  disposeWorkspace(scope: RetrievalWorkspaceScope): Promise<void>;
}

export const INativeRetrievalBridgeService = createServiceDescriptor<INativeRetrievalBridgeService>("retrieval:native-bridge");

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function canonicalizeRelPath(raw: string): string {
  if (!raw || /[\0\r\n]/u.test(raw)) throw new NativeRetrievalError("invalid_retrieval_input", "Invalid relative path.");
  const segments = raw.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "").replace(/^\/+/u, "").trim().split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) throw new NativeRetrievalError("invalid_retrieval_input", `Unsafe relative repository path: ${raw}`);
  return segments.join("/");
}

function percentile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return round6(sorted[Math.min(sorted.length - 1, Math.round((sorted.length - 1) * q))] ?? 0);
}

function pairedBootstrapCi95(diffs: readonly number[], seed: number, samples = 2000): { lower: number; upper: number } {
  let state = seed >>> 0;
  const rng = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const replicates: number[] = [];
  for (let b = 0; b < samples; b += 1) {
    let sum = 0;
    for (let i = 0; i < diffs.length; i += 1) sum += diffs[Math.floor(rng() * diffs.length)] ?? 0;
    replicates.push(sum / diffs.length);
  }
  replicates.sort((a, b) => a - b);
  return { lower: round6(replicates[Math.floor(0.025 * samples)] ?? 0), upper: round6(replicates[Math.floor(0.975 * samples)] ?? 0) };
}

function createDefaultTier1Adapter(): Tier1FimAdapter {
  let seq = 0;
  const stores = new Map<string, { targetPath: string; importStems: Set<string>; files: Map<string, LocalizedFile> }>();
  return {
    async createHandle({ targetPath, importAnchor }) {
      const id = `fim-h-${++seq}`;
      const importStems = new Set(
        [...importAnchor.matchAll(/(?:from|import)\s+["']?([A-Za-z0-9_./-]+)["']?/gu)]
          .map((m) => (m[1] ?? "").replace(/\.[A-Za-z0-9]+$/u, "").split("/").pop()?.toLowerCase() ?? "").filter(Boolean),
      );
      stores.set(id, { targetPath, importStems, files: new Map() });
      return id;
    },
    async updateHandle(handleId, changes) {
      const entry = stores.get(handleId);
      if (!entry) throw new NativeRetrievalError("invalid_retrieval_input", `Unknown Tier-1 handle ${handleId}`);
      for (const [relPath, file] of Object.entries(changes)) {
        if (relPath === entry.targetPath) continue;
        if (file === null) entry.files.delete(relPath);
        else entry.files.set(relPath, { path: relPath, source: file.source, signatures: [...file.signatures] });
      }
    },
    async queryHandle(handleId, { maxSiblings }) {
      const entry = stores.get(handleId);
      if (!entry) throw new NativeRetrievalError("invalid_retrieval_input", `Unknown Tier-1 handle ${handleId}`);
      const targetDir = path.posix.dirname(entry.targetPath);
      return [...entry.files.values()]
        .map((file) => {
          const stem = path.posix.basename(file.path).replace(/\.[A-Za-z0-9]+$/u, "").toLowerCase();
          return { file, score: (entry.importStems.has(stem) ? 5 : 0) + (path.posix.dirname(file.path) === targetDir ? 2 : 0) + Math.min(1, file.signatures.length * 0.1) };
        })
        .sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path))
        .slice(0, maxSiblings).map((row) => row.file);
    },
    async releaseHandle(handleId) { stores.delete(handleId); },
  };
}

export class NativeRetrievalBridgeService implements INativeRetrievalBridgeService {
  readonly #logger: ServiceLogger;
  readonly #tier1Adapter: Tier1FimAdapter;
  readonly #tier2Adapter: Tier2LocatorAdapter | undefined;
  readonly #maxCachedHandles: number;
  readonly #handles = new Map<string, { handleId: string; targetPath: string; importAnchorDigest: string }>();
  readonly #editsByOwner = new Map<string, RecentEdits>();
  readonly #tier1Latencies = new Map<string, number[]>();

  constructor(options?: { readonly logger?: ServiceLogger; readonly tier1Adapter?: Tier1FimAdapter; readonly tier2Adapter?: Tier2LocatorAdapter; readonly maxCachedHandles?: number }) {
    this.#logger = options?.logger ?? createServiceLogger("NativeRetrievalBridgeService");
    this.#tier1Adapter = options?.tier1Adapter ?? createDefaultTier1Adapter();
    this.#tier2Adapter = options?.tier2Adapter;
    this.#maxCachedHandles = Math.max(1, options?.maxCachedHandles ?? 32);
  }

  #resolveOwner(scope: RetrievalWorkspaceScope): { workspaceKey: string; ownerKey: string } {
    if (!scope.workspacePath?.trim()) throw new NativeRetrievalError("invalid_retrieval_input", "workspacePath is required.");
    const workspaceKey = resolveWorkspaceKey({ workspacePath: scope.workspacePath, ...(scope.workspaceIdentity !== undefined ? { workspaceIdentity: scope.workspaceIdentity } : {}) });
    const session = scope.remoteSessionId?.trim() ?? "";
    return { workspaceKey, ownerKey: session ? `${workspaceKey}::session:${session}` : workspaceKey };
  }

  async recordRecentEdit(scope: RetrievalWorkspaceScope, hunk: string): Promise<void> {
    const { ownerKey } = this.#resolveOwner(scope);
    const edits = this.#editsByOwner.get(ownerKey) ?? new RecentEdits();
    this.#editsByOwner.set(ownerKey, edits);
    edits.record(neutralizeControls(hunk, RESERVED_FIM_SENTINELS));
  }

  async assembleTier1FimContext(request: AssembleTier1FimRequest): Promise<AssembleTier1FimResponse> {
    const t0 = performance.now();
    const { workspaceKey, ownerKey } = this.#resolveOwner(request);
    const targetPath = canonicalizeRelPath(request.targetPath);
    const importAnchor = request.importAnchor ?? "";
    const importAnchorDigest = sha256Hex(importAnchor);

    let current = this.#handles.get(ownerKey);
    const handleReused = Boolean(current && current.targetPath === targetPath && current.importAnchorDigest === importAnchorDigest);
    if (handleReused && current) {
      this.#handles.delete(ownerKey); this.#handles.set(ownerKey, current);
    } else {
      if (current) { this.#handles.delete(ownerKey); await this.#tier1Adapter.releaseHandle(current.handleId); }
      while (this.#handles.size >= this.#maxCachedHandles) {
        const oldestKey = this.#handles.keys().next().value;
        if (oldestKey === undefined) break;
        const evicted = this.#handles.get(oldestKey);
        this.#handles.delete(oldestKey);
        if (evicted) await this.#tier1Adapter.releaseHandle(evicted.handleId);
      }
      current = { handleId: await this.#tier1Adapter.createHandle({ ownerKey, targetPath, importAnchor }), targetPath, importAnchorDigest };
      this.#handles.set(ownerKey, current);
    }

    if (request.siblingUpdates) {
      const normalized: Record<string, LocalizedFile | null> = {};
      for (const [rawPath, file] of Object.entries(request.siblingUpdates)) {
        const canon = canonicalizeRelPath(rawPath);
        if (canon !== targetPath) normalized[canon] = file === null ? null : { ...file, path: canon };
      }
      await this.#tier1Adapter.updateHandle(current.handleId, normalized);
    }

    const siblings = (await this.#tier1Adapter.queryHandle(current.handleId, {
      prefix: request.prefix ?? "", suffix: request.suffix ?? "", maxSiblings: Math.max(1, Math.min(8, request.maxSiblings ?? 3)),
    })).filter((s) => canonicalizeRelPath(s.path) !== targetPath);

    const extraControls = [...RESERVED_FIM_SENTINELS, ...(request.extraControls ?? [])];
    const countTokens = request.countTokens ?? ((text: string) => Math.max(Number(text.length > 0), Math.ceil(text.length / 4)));
    const anchor0Context = packContext(
      request.anchor, siblings, request.query, this.#editsByOwner.get(ownerKey)?.snapshot() ?? [],
      request.tokenBudget ?? 2048, countTokens, extraControls,
    );

    let [assembledPrompt, layout]: [string | null, Layout | null] = [null, null];
    if (request.dialectFamily) {
      const formatted = formatFim(request.dialectFamily, request.fimMode ?? "SPM", request.prefix ?? "", request.suffix ?? "", extraControls);
      if (!formatted.ok) throw new NativeRetrievalError("invalid_retrieval_input", `Unsupported FIM mode for ${request.dialectFamily}`);
      [assembledPrompt, layout] = [anchor0Context + formatted.prompt, formatted.layout];
    }

    const assemblyMs = round6(performance.now() - t0);
    const ring = this.#tier1Latencies.get(ownerKey) ?? [];
    ring.push(assemblyMs);
    if (ring.length > 128) ring.shift();
    this.#tier1Latencies.set(ownerKey, ring);
    const [p50Ms, p95Ms] = [percentile(ring, 0.5), percentile(ring, 0.95)];
    this.#logger.debug(request.traceId, "Tier-1 FIM assembled", { workspaceKey, handleId: current.handleId, siblings: siblings.length, assemblyMs, p95Ms });
    return {
      workspaceKey, ownerKey, handleId: current.handleId, handleReused, anchor0Context,
      anchor0ByteLength: Buffer.byteLength(anchor0Context, "utf8"), assembledPrompt, layout,
      siblingPaths: siblings.map((s) => s.path), assemblyMs, p50Ms, p95Ms, withinLatencyBudget: p95Ms <= TIER1_FIM_P95_BUDGET_MS,
    };
  }

  async verifyTier2IndexPath(params: RetrievalWorkspaceScope & { readonly indexPath: string; readonly schemaVersion?: string }): Promise<string> {
    this.#resolveOwner(params);
    if ((params.schemaVersion ?? TIER2_INDEX_SCHEMA_VERSION) !== TIER2_INDEX_SCHEMA_VERSION) {
      throw new NativeRetrievalError("stale_index_schema_refused", `Expected schema ${TIER2_INDEX_SCHEMA_VERSION}.`);
    }
    const hasDotDot = (p: string) => p.replaceAll("\\", "/").split("/").includes("..");
    if (!path.isAbsolute(params.workspacePath) || !path.isAbsolute(params.indexPath) || params.indexPath.includes("\0") || hasDotDot(params.workspacePath) || hasDotDot(params.indexPath)) {
      throw new NativeRetrievalError("repo_local_index_poisoning_refused", "Workspace and Tier-2 index paths must be normalized absolute paths.");
    }
    let repoReal: string;
    try { repoReal = await realpath(params.workspacePath); }
    catch { throw new NativeRetrievalError("invalid_retrieval_input", "Workspace path does not exist."); }

    const absIndex = path.resolve(params.indexPath);
    if (absIndex === params.workspacePath || absIndex.startsWith(`${params.workspacePath}${path.sep}`)) {
      throw new NativeRetrievalError("repo_local_index_poisoning_refused", "Tier-2 index path lies inside workspacePath.");
    }
    let [probe, deepestExisting] = [absIndex, null as string | null];
    const tailSegments: string[] = [];
    for (;;) {
      if (!(process.platform === "darwin" && DARWIN_SYSTEM_SYMLINKS.has(probe))) {
        try {
          if ((await lstat(probe)).isSymbolicLink()) throw new NativeRetrievalError("repo_local_index_poisoning_refused", `Symbolic link refused in Tier-2 index path: ${probe}`);
          if (deepestExisting === null) deepestExisting = probe;
        } catch (error) {
          if (error instanceof NativeRetrievalError) throw error;
          if (deepestExisting === null) tailSegments.unshift(path.basename(probe));
        }
      } else if (deepestExisting === null) deepestExisting = probe;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const resolvedIndex = path.join(await realpath(deepestExisting ?? path.parse(absIndex).root), ...tailSegments);
    if (resolvedIndex === repoReal || resolvedIndex.startsWith(`${repoReal}${path.sep}`)) {
      throw new NativeRetrievalError("repo_local_index_poisoning_refused", "Resolved Tier-2 index path lies inside repository root.");
    }
    return resolvedIndex;
  }

  async locateTier2AgentTargets(request: Tier2LocateRequest): Promise<Tier2LocateResponse> {
    if (request.destinationSlot === "fim_anchor0") throw new NativeRetrievalError("tier2_anchor0_slot_forbidden", "Tier-2 localization results cannot enter the Anchor-0 FIM slot.");
    const { workspaceKey, ownerKey } = this.#resolveOwner(request);
    const resolvedIndexPath = await this.verifyTier2IndexPath(request);
    if (!this.#tier2Adapter) throw new NativeRetrievalError("invalid_retrieval_input", "No Tier-2 locator adapter configured.");
    const mode = request.mode ?? "hybrid_graph";
    const t0 = performance.now();
    const out = await this.#tier2Adapter.locate({ ownerKey, resolvedIndexPath, query: request.query, limit: Math.max(1, Math.min(50, request.limit ?? 10)), mode });
    const elapsedMs = round6(out.elapsedMs ?? performance.now() - t0);
    this.#logger.debug(request.traceId, "Tier-2 locate finished", { workspaceKey, mode, hitCount: out.hits.length, elapsedMs });
    return { workspaceKey, ownerKey, resolvedIndexPath, mode, hits: out.hits, elapsedMs, withinLatencyBudget: elapsedMs <= TIER2_LOCATOR_P95_BUDGET_MS };
  }

  async evaluateTier2Holdout(input: { readonly cases: readonly Tier2HoldoutCase[]; readonly rankerSources?: Readonly<Record<string, string>>; readonly enforceBlindHoldoutMinimums?: boolean; readonly seed?: number }): Promise<Tier2HoldoutReport> {
    if (input.cases.length === 0) throw new NativeRetrievalError("invalid_retrieval_input", "Holdout requires at least one case.");
    const [seenIds, repos, mrrDiffs] = [new Set<string>(), new Set<string>(), [] as number[]];
    let [candMrrSum, baseMrrSum, candP5Sum, baseP5Sum, candRawP5Sum] = [0, 0, 0, 0, 0];
    const scoreList = (ranked: readonly string[], relevant: ReadonlySet<string>) => {
      const deduped = [...new Set(ranked.map(canonicalizeRelPath))];
      const hitIdx = deduped.findIndex((p) => relevant.has(p));
      const hitsTop5 = deduped.slice(0, 5).filter((p) => relevant.has(p)).length;
      return { rr: hitIdx >= 0 ? 1 / (hitIdx + 1) : 0, p5: hitsTop5 / Math.min(5, relevant.size), rawP5: hitsTop5 / 5 };
    };
    for (const row of input.cases) {
      if (!row.caseId.trim() || !row.repoId.trim() || seenIds.has(row.caseId) || row.relevantPaths.length === 0) {
        throw new NativeRetrievalError("invalid_retrieval_input", `Invalid Tier-2 holdout case: ${row.caseId}`);
      }
      seenIds.add(row.caseId); repos.add(row.repoId.trim().toLowerCase());
      const relevant = new Set(row.relevantPaths.map(canonicalizeRelPath));
      const [cand, base] = [scoreList(row.hybridRankedPaths, relevant), scoreList(row.baselineRankedPaths, relevant)];
      candMrrSum += cand.rr; baseMrrSum += base.rr; candP5Sum += cand.p5; baseP5Sum += base.p5; candRawP5Sum += cand.rawP5;
      mrrDiffs.push(cand.rr - base.rr);
    }
    const n = input.cases.length;
    const [candidateMrr, baselineMrr] = [round6(candMrrSum / n), round6(baseMrrSum / n)];
    const [mrrLift, mrrLiftPoints] = [round6(candidateMrr - baselineMrr), round6((candidateMrr - baselineMrr) * 100)];
    const [candidatePrecisionAt5, baselinePrecisionAt5, candidateRawPrecisionAt5] = [round6(candP5Sum / n), round6(baseP5Sum / n), round6(candRawP5Sum / n)];
    const ci = pairedBootstrapCi95(mrrDiffs, input.seed ?? 3329);
    const benchmarkLookupMatches = Object.entries(input.rankerSources ?? {}).flatMap(([f, src]) => scanRankerSourceForBenchmarkLookup(src, f));
    const gates = {
      passesMrrLiftGate: mrrLiftPoints >= TIER2_MIN_MRR_LIFT_POINTS, passesPrecisionAt5Gate: candidatePrecisionAt5 >= TIER2_MIN_PRECISION_AT_5,
      passesBootstrapSignificance: ci.lower > 0, passesAntiGoodhart: benchmarkLookupMatches.length === 0,
      passesBlindHoldoutSize: !input.enforceBlindHoldoutMinimums || (repos.size >= MIN_BLIND_HOLDOUT_UNSEEN_REPOS && n >= MIN_BLIND_HOLDOUT_POST_CUTOFF_CASES),
    };
    const promoted = Object.values(gates).every(Boolean);
    this.#logger.info(undefined, "Tier-2 holdout evaluated", { caseCount: n, mrrLiftPoints, candidatePrecisionAt5, promoted });
    return { caseCount: n, unseenRepoCount: repos.size, candidateMrr, baselineMrr, mrrLift, mrrLiftPoints, mrrCi95Lower: ci.lower, mrrCi95Upper: ci.upper, candidatePrecisionAt5, baselinePrecisionAt5, candidateRawPrecisionAt5, benchmarkLookupMatches, gates, promoted };
  }

  async evaluateTier1Holdout(input: { readonly cases: readonly Tier1HoldoutCase[]; readonly seed?: number }): Promise<Tier1HoldoutReport> {
    if (input.cases.length === 0) throw new NativeRetrievalError("invalid_retrieval_input", "Tier-1 holdout requires cases.");
    const [seen, diffs, latencies] = [new Set<string>(), [] as number[], [] as number[]];
    let [candSum, baseSum, kvHits, kvTotal] = [0, 0, 0, 0];
    for (const row of input.cases) {
      if (!row.caseId.trim() || seen.has(row.caseId) || ![row.candidateScore, row.baselineScore].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) {
        throw new NativeRetrievalError("invalid_retrieval_input", `Invalid Tier-1 holdout case: ${row.caseId}`);
      }
      seen.add(row.caseId); candSum += row.candidateScore; baseSum += row.baselineScore; diffs.push(row.candidateScore - row.baselineScore);
      if (row.ffiLatencyMs !== undefined) latencies.push(row.ffiLatencyMs);
      if (row.kvPrefixHit !== undefined) { kvTotal += 1; if (row.kvPrefixHit) kvHits += 1; }
    }
    const n = input.cases.length;
    const [candidateMean, baselineMean] = [round6(candSum / n), round6(baseSum / n)];
    const liftPoints = round6((candidateMean - baselineMean) * 100);
    const ci = pairedBootstrapCi95(diffs, input.seed ?? 3328);
    const [p95LatencyMs, kvPrefixHitRate] = [latencies.length > 0 ? percentile(latencies, 0.95) : null, kvTotal > 0 ? round6(kvHits / kvTotal) : null];
    const gates = {
      passesLiftGate: liftPoints >= TIER1_MIN_LIFT_POINTS, passesBootstrapSignificance: ci.lower > 0,
      passesLatencyGate: p95LatencyMs === null || p95LatencyMs <= TIER1_FIM_P95_BUDGET_MS,
      passesKvReuseGate: kvPrefixHitRate === null || kvPrefixHitRate >= 0.75,
    };
    return { caseCount: n, candidateMean, baselineMean, liftPoints, ci95Lower: ci.lower, ci95Upper: ci.upper, p95LatencyMs, kvPrefixHitRate, gates, promoted: Object.values(gates).every(Boolean) };
  }

  async disposeWorkspace(scope: RetrievalWorkspaceScope): Promise<void> {
    const { ownerKey } = this.#resolveOwner(scope);
    const existing = this.#handles.get(ownerKey);
    this.#handles.delete(ownerKey); this.#editsByOwner.delete(ownerKey); this.#tier1Latencies.delete(ownerKey);
    if (existing) await this.#tier1Adapter.releaseHandle(existing.handleId);
  }
}
