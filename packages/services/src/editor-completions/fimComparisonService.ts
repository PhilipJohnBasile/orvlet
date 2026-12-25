// Preregistered inline-completion model comparison on the Local Host (row 1716;
// specs/inline-completion-comparison.md): reads the project's files at its HEAD commit through Git,
// freezes a hole set and the comparison contract, runs every hole against every registered local
// fill-in-the-middle model with greedy decoding and the same prompt format, scores and decides with
// the registered rule. One run per contract; the rule cannot change after results exist.
import { createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";
import {
  FIM_COMPARISON_BOOTSTRAP_SAMPLES,
  FIM_COMPARISON_CONTRACT_ID,
  FIM_COMPARISON_DECISION_RULE,
  FIM_COMPARISON_MAX_FILE_CHARS,
  FIM_COMPARISON_MAX_FILES,
  FIM_COMPARISON_METRIC,
  FIM_COMPARISON_BINS,
  fimComparisonContractSchema,
  fimComparisonRegisterRequestSchema,
  fimExactMatch,
  fimMaxTokens,
  fimStopTokens,
  formatFimPrompt,
  isOrvletEngineBaseUrl,
  isSecretFilePath,
  materializeFimHoles,
  sameFimFormat,
  scoreFimComparison,
  type FimComparisonContract,
  type FimComparisonModelOption,
  type FimComparisonRegisterRequest,
  type FimComparisonResults,
  type FimComparisonState,
  type FimHole,
  type FimModelFormat,
  type FimModelIdentity,
  type FimSourceFile,
  type OrvletEngineEndpoint,
} from "@orvlet/shared";
import type { GitCommandProvider } from "../git/providers/gitCommandProvider.js";
import { isLoopbackProviderBaseUrl } from "@orvlet/provider";
import { completionFimFormat, isAuthenticatedLoopbackFimProvider, type CompletionProviderFacts } from "./completionFimFormat.js";

const SOURCE_EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "py", "pyi", "rs", "java", "kt", "go", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "rb", "php", "scala", "lua", "sh", "zig", "dart",
]);
const SKIPPED_SEGMENTS = /(?:^|\/)(?:node_modules|vendor|dist|build|out|target|coverage|third[-_]party|\.git)\//u;
const REQUEST_TIMEOUT_MS = 60_000;

export interface FimComparisonServiceOptions {
  /** `{data}/fim-comparisons`: one folder per project key. */
  directory: string;
  git: GitCommandProvider;
  /** Models of the configured providers (provider id, provider name, model ids). */
  listModels(): Array<{ providerId: string; providerName: string; modelIds: string[] }>;
  describeProvider(providerId: string): CompletionProviderFacts | null;
  engineEndpoint?: () => Promise<OrvletEngineEndpoint>;
  describeEngineModel?: (modelId: string) => Promise<FimModelIdentity | null>;
  resolveBearerToken?: (providerId: string) => Promise<string | null>;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  logger?: { info(message: string, details?: Record<string, unknown>): void; warn(message: string, details?: Record<string, unknown>): void };
}

export interface FimComparisonService {
  listModels(): Promise<FimComparisonModelOption[]>;
  get(request: { workspacePath: string; workspaceIdentity?: string }): Promise<FimComparisonState>;
  register(request: FimComparisonRegisterRequest): Promise<FimComparisonState>;
  run(request: { workspacePath: string; workspaceIdentity?: string; contractHash: string }): Promise<FimComparisonState>;
  cancel(request: { workspacePath: string; workspaceIdentity?: string }): Promise<void>;
}

export class FimComparisonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FimComparisonError";
  }
}

export interface FimEvalCandidateRow { readonly id: string; readonly source: string; readonly views: readonly string[]; readonly modes?: readonly string[] }
export interface FimEvalCellAssignment { readonly source: string; readonly view: string; readonly mode: string; readonly slotIndex: number; readonly rowId: string }
export interface FimEvalUnfilledCell { readonly source: string; readonly view: string; readonly mode: string; readonly required: number; readonly matched: number; readonly deficit: number }
export interface FimEvalCellMatchResult {
  readonly assignments: readonly FimEvalCellAssignment[];
  readonly totalSlots: number; readonly matchedSlots: number; readonly coverage: number; readonly complete: boolean;
  readonly unfilledCells: readonly FimEvalUnfilledCell[];
}

/** Deterministic Hopcroft-Karp bipartite matching for `(source, view, mode)` eval cells; fails closed on missing cells. */
export function matchFimEvalCells(input: { rows: readonly FimEvalCandidateRow[]; sources: readonly string[]; views: readonly string[]; modes: readonly string[]; perCell?: number; failClosed?: boolean }): FimEvalCellMatchResult {
  const perCell = input.perCell ?? 1;
  if (!Number.isInteger(perCell) || perCell < 1) throw new FimComparisonError(`perCell must be a positive integer; got ${String(perCell)}.`);
  const sources = [...new Set(input.sources.map((s) => s.trim()).filter(Boolean))].sort();
  const views = [...new Set(input.views.map((v) => v.trim()).filter(Boolean))].sort();
  const modes = [...new Set(input.modes.map((m) => m.trim()).filter(Boolean))].sort();
  if (!sources.length || !views.length || !modes.length) throw new FimComparisonError("sources, views, and modes must each contain at least one non-empty value.");
  const seen = new Set<string>();
  const rows = input.rows.map((row) => {
    const id = row.id.trim();
    if (!id) throw new FimComparisonError("Every FIM evaluation row must have a non-empty id.");
    if (seen.has(id)) throw new FimComparisonError(`Duplicate FIM evaluation row id: ${id}.`);
    seen.add(id);
    return { id, source: row.source.trim(), views: new Set(row.views.map((v) => v.trim()).filter(Boolean)), modes: row.modes ? new Set(row.modes.map((m) => m.trim()).filter(Boolean)) : null };
  }).sort((l, r) => l.source.localeCompare(r.source) || l.id.localeCompare(r.id));
  const slots: Array<{ source: string; view: string; mode: string; slotIndex: number }> = [];
  for (const source of sources) for (const view of views) for (const mode of modes) for (let slotIndex = 0; slotIndex < perCell; slotIndex += 1) slots.push({ source, view, mode, slotIndex });
  const adj = rows.map((row) => slots.flatMap((slot, v) => (row.source === slot.source && row.views.has(slot.view) && (row.modes === null || row.modes.has(slot.mode)) ? [v] : [])));
  const INF = Number.MAX_SAFE_INTEGER;
  const pairU = new Int32Array(rows.length).fill(-1);
  const pairV = new Int32Array(slots.length).fill(-1);
  const dist = new Int32Array(rows.length);
  const bfs = () => {
    const queue: number[] = [];
    let found = false;
    for (let u = 0; u < rows.length; u += 1) { dist[u] = pairU[u] === -1 ? 0 : INF; if (pairU[u] === -1) queue.push(u); }
    for (let head = 0; head < queue.length; head += 1) {
      const u = queue[head]!;
      for (const v of adj[u]!) {
        const mu = pairV[v]!;
        if (mu === -1) found = true;
        else if (dist[mu] === INF) { dist[mu] = dist[u]! + 1; queue.push(mu); }
      }
    }
    return found;
  };
  const dfs = (u: number): boolean => {
    for (const v of adj[u]!) {
      const mu = pairV[v]!;
      if (mu === -1 || (dist[mu] === dist[u]! + 1 && dfs(mu))) { pairU[u] = v; pairV[v] = u; return true; }
    }
    dist[u] = INF;
    return false;
  };
  while (bfs()) for (let u = 0; u < rows.length; u += 1) if (pairU[u] === -1) dfs(u);
  const assignments: FimEvalCellAssignment[] = [];
  const counts = new Map<string, number>();
  for (let v = 0; v < slots.length; v += 1) {
    const u = pairV[v]!;
    if (u === -1) continue;
    const s = slots[v]!;
    assignments.push({ ...s, rowId: rows[u]!.id });
    const k = `${s.source}\u0000${s.view}\u0000${s.mode}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const unfilledCells: FimEvalUnfilledCell[] = [];
  for (const source of sources) for (const view of views) for (const mode of modes) {
    const matched = counts.get(`${source}\u0000${view}\u0000${mode}`) ?? 0;
    if (matched < perCell) unfilledCells.push({ source, view, mode, required: perCell, matched, deficit: perCell - matched });
  }
  const result: FimEvalCellMatchResult = { assignments, totalSlots: slots.length, matchedSlots: assignments.length, coverage: slots.length ? assignments.length / slots.length : 1, complete: unfilledCells.length === 0, unfilledCells };
  if ((input.failClosed ?? true) && unfilledCells.length > 0) {
    throw new FimComparisonError(`FIM evaluation cell matching failed closed (${assignments.length}/${slots.length} filled): missing ${unfilledCells.slice(0, 6).map((c) => `(${c.source}, ${c.view}, ${c.mode}): ${c.matched}/${c.required}`).join(", ")}.`);
  }
  return result;
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  return value;
}
const canonicalHash = (value: unknown) => sha256(JSON.stringify(canonical(value)));

function keyOf(request: { workspacePath: string; workspaceIdentity?: string }): string {
  return request.workspaceIdentity?.trim() || request.workspacePath;
}

async function readJson<T>(path: string): Promise<T | undefined> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function createFimComparisonService(options: FimComparisonServiceOptions): FimComparisonService {
  const now = options.now ?? Date.now;
  const fetcher = options.fetch ?? globalThis.fetch;
  const running = new Map<string, { controller: AbortController; done: number; total: number }>();
  const folderOf = (key: string) => join(options.directory, sha256(key).slice(0, 32));

  const bearerAuthAvailable = Boolean(options.resolveBearerToken);
  const resolveModelMeta = async (facts: CompletionProviderFacts | null, modelId: string): Promise<FimModelIdentity | null> =>
    facts?.engine && options.describeEngineModel && /^library\//iu.test(modelId)
      ? await options.describeEngineModel(modelId).catch(() => null)
      : null;
  const unavailableReasonFor = (facts: CompletionProviderFacts | null): string =>
    !facts
      ? "The provider is not configured."
      : facts.engine || (facts.local && facts.apiType === "openai-chat-completions" && (facts.keyless || isAuthenticatedLoopbackFimProvider(facts, bearerAuthAvailable)))
        ? "Automatic fill-in-the-middle format requires Wisp or a supported Qwen, DeepSeek or StarCoder model."
        : "Only models on a keyless local server, an authenticated loopback FIM server, or the Orvlet Engine can be compared.";
  const modelOptions = async (): Promise<FimComparisonModelOption[]> =>
    await Promise.all(
      options.listModels().flatMap((provider) =>
        provider.modelIds.map(async (modelId): Promise<FimComparisonModelOption> => {
          const facts = options.describeProvider(provider.providerId);
          const format = facts ? completionFimFormat("auto", modelId, facts, Boolean(options.engineEndpoint), bearerAuthAvailable, await resolveModelMeta(facts, modelId)) : null;
          return format
            ? { providerId: provider.providerId, providerName: provider.providerName, modelId, format }
            : { providerId: provider.providerId, providerName: provider.providerName, modelId, unavailableReason: unavailableReasonFor(facts) };
        }),
      ),
    );

  const readState = async (key: string): Promise<FimComparisonState> => {
    const folder = folderOf(key);
    const current = await readJson<{ contractHash: string }>(join(folder, "current.json"));
    const live = running.get(key);
    if (!current) return live ? { running: { done: live.done, total: live.total } } : {};
    const parsed = fimComparisonContractSchema.safeParse(await readJson(join(folder, current.contractHash, "contract.json")));
    if (!parsed.success || canonicalHash(parsed.data) !== current.contractHash) return { error: "The registered comparison's files were changed or damaged; register it again." };
    const results = await readJson<FimComparisonResults>(join(folder, current.contractHash, "results.json"));
    return {
      contract: parsed.data,
      contractHash: current.contractHash,
      ...(results && results.contractHash === current.contractHash ? { results } : {}),
      ...(live ? { running: { done: live.done, total: live.total } } : {}),
    };
  };

  /** Tracked source files at HEAD, read from Git objects (the commit, not the working tree). */
  const filesAtHead = async (cwd: string): Promise<{ commit: string; files: FimSourceFile[] }> => {
    const git = async (args: string[], maxOutputBytes = 64 * 1024 * 1024) => {
      const result = await options.git.run({ cwd, args, trust: "read", timeoutMs: 60_000, maxOutputBytes });
      if (result.exitCode !== 0 || result.timedOut) throw new FimComparisonError(`Git could not read the project (${result.stderr.trim().split("\n")[0] ?? "unknown error"}).`);
      return result.stdout;
    };
    const commit = (await git(["rev-parse", "HEAD"])).trim();
    if (!/^[0-9a-f]{40,64}$/u.test(commit)) throw new FimComparisonError("The project has no commit to compare on.");
    const entries = (await git(["ls-tree", "-r", "-z", "-l", "HEAD"]))
      .split("\0")
      .filter(Boolean)
      .flatMap((line) => {
        const match = /^(\d+) blob ([0-9a-f]+)\s+(\d+|-)\t(.+)$/u.exec(line);
        if (!match || match[1] === "120000") return [];
        const path = match[4]!;
        const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
        if (!SOURCE_EXTENSIONS.has(extension) || SKIPPED_SEGMENTS.test(path) || isSecretFilePath(path)) return [];
        if (Number(match[3]) > FIM_COMPARISON_MAX_FILE_CHARS * 4) return [];
        return [{ path, blob: match[2]! }];
      })
      // A deterministic sample when the project is large: the paths with the smallest hashes.
      .sort((left, right) => (sha256(left.path) < sha256(right.path) ? -1 : 1))
      .slice(0, FIM_COMPARISON_MAX_FILES);
    const files: FimSourceFile[] = [];
    for (const entry of entries) {
      const text = await git(["cat-file", "blob", entry.blob], FIM_COMPARISON_MAX_FILE_CHARS * 4 + 1);
      if (text.includes("\0") || text.length > FIM_COMPARISON_MAX_FILE_CHARS) continue;
      files.push({ path: entry.path, text });
    }
    return { commit, files };
  };

  const target = async (provider: CompletionProviderFacts): Promise<{ baseUrl: string; headers: Record<string, string> }> => {
    if (provider.engine) {
      if (!options.engineEndpoint) throw new FimComparisonError("This Host has no Orvlet Engine.");
      const endpoint = await options.engineEndpoint();
      if (!isOrvletEngineBaseUrl(endpoint.baseUrl)) throw new FimComparisonError("The Orvlet Engine endpoint is not a loopback address.");
      return { baseUrl: endpoint.baseUrl, headers: { authorization: `Bearer ${endpoint.token}` } };
    }
    if (provider.keyless) return { baseUrl: provider.baseUrl!, headers: {} };
    if (!provider.baseUrl || !isLoopbackProviderBaseUrl(provider.baseUrl)) {
      throw new FimComparisonError("Authenticated FIM is only allowed for loopback endpoints.");
    }
    const token = await options.resolveBearerToken?.(provider.providerId);
    if (!token?.trim()) throw new FimComparisonError("The saved API key is missing on this Mac.");
    return { baseUrl: provider.baseUrl, headers: { authorization: `Bearer ${token.trim()}` } };
  };

  const complete = async (model: { providerId: string; modelId: string }, hole: FimHole, format: FimModelFormat, signal: AbortSignal): Promise<string> => {
    const provider = options.describeProvider(model.providerId);
    const modelMeta = await resolveModelMeta(provider, model.modelId);
    if (!provider || completionFimFormat("auto", model.modelId, provider, Boolean(options.engineEndpoint), bearerAuthAvailable, modelMeta) !== format) {
      throw new FimComparisonError(`${model.modelId} can no longer be compared with the ${format} format.`);
    }
    const destination = await target(provider);
    const response = await fetcher(`${destination.baseUrl.replace(/\/+$/u, "")}/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...destination.headers },
      body: JSON.stringify({
        model: model.modelId,
        prompt: formatFimPrompt(hole.prefix, hole.suffix, format),
        max_tokens: fimMaxTokens(hole.target),
        temperature: 0,
        top_p: 1,
        stream: false,
        stop: fimStopTokens(format),
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      redirect: "error",
    });
    if (!response.ok) throw new FimComparisonError(`The model server answered ${response.status}.`);
    const body = (await response.json()) as { choices?: Array<{ text?: unknown }> };
    const text = body.choices?.[0]?.text;
    if (typeof text !== "string") throw new FimComparisonError("The model server's answer has no completion text.");
    return text;
  };

  return {
    async listModels() {
      return await modelOptions();
    },

    async get(request) {
      return await readState(keyOf(request));
    },

    async register(raw) {
      const parsed = fimComparisonRegisterRequestSchema.safeParse(raw);
      if (!parsed.success) throw new FimComparisonError(`The comparison request is not valid: ${parsed.error.issues[0]?.message ?? "unexpected value"}.`);
      const request = parsed.data;
      const key = keyOf(request);
      if (running.has(key)) throw new FimComparisonError("A comparison is running for this project.");
      const existing = await readState(key);
      if (existing.results && !request.startNew) {
        throw new FimComparisonError("Results exist for the registered comparison, so its rule cannot change. Start a new comparison to register another one; the results are kept.");
      }
      const optionsByKey = new Map((await modelOptions()).map((option) => [`${option.providerId}\u0000${option.modelId}`, option]));
      const formats = request.models.map((model) => optionsByKey.get(`${model.providerId}\u0000${model.modelId}`)?.format ?? null);
      const missing = request.models.find((_, index) => formats[index] === null);
      if (missing) throw new FimComparisonError(`${missing.modelId} cannot take part: ${optionsByKey.get(`${missing.providerId}\u0000${missing.modelId}`)?.unavailableReason ?? "it is not installed."}`);
      const format = sameFimFormat(formats);
      if (!format) throw new FimComparisonError("Every model must use the same fill-in-the-middle prompt format; choose models of one family.");
      if (new Set(request.models.map((model) => `${model.providerId}\u0000${model.modelId}`)).size !== request.models.length) {
        throw new FimComparisonError("Choose each model once.");
      }
      const { commit, files } = await filesAtHead(request.workspacePath);
      const holes = materializeFimHoles(files, { perBin: request.perBin, contractId: FIM_COMPARISON_CONTRACT_ID, hash: sha256 });
      const holesPerBin = Object.fromEntries(FIM_COMPARISON_BINS.map((bin) => [bin.name, holes.filter((hole) => hole.bin === bin.name).length]));
      if (FIM_COMPARISON_BINS.some((bin) => holesPerBin[bin.name] === 0)) {
        throw new FimComparisonError("The project's committed source files are too small to make holes of every length.");
      }
      const holeSetHash = canonicalHash(holes);
      const contract: FimComparisonContract = fimComparisonContractSchema.parse({
        version: 1,
        contractId: FIM_COMPARISON_CONTRACT_ID,
        registeredAt: now(),
        workspaceKey: key,
        commit,
        holeSetHash,
        holes: holes.length,
        perBin: request.perBin,
        holesPerBin,
        files: new Set(holes.map((hole) => hole.path)).size,
        format,
        models: request.models,
        decoding: { temperature: 0, topP: 1, maxTokens: "ceil(chars / 2) + 16, at most 512", stop: fimStopTokens(format) },
        metric: FIM_COMPARISON_METRIC,
        bootstrap: { cluster: "file", samples: FIM_COMPARISON_BOOTSTRAP_SAMPLES, seed: request.seed ?? 20_260_731, interval: "percentile 2.5% to 97.5%" },
        decision: FIM_COMPARISON_DECISION_RULE,
      });
      const contractHash = canonicalHash(contract);
      const folder = join(folderOf(key), contractHash);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await atomicWritePrivateTextFile(join(folder, "contract.json"), `${JSON.stringify(contract, null, 2)}\n`);
      await atomicWritePrivateTextFile(join(folder, "holes.jsonl"), `${holes.map((hole) => JSON.stringify(hole)).join("\n")}\n`);
      await atomicWritePrivateTextFile(join(folderOf(key), "current.json"), `${JSON.stringify({ contractHash })}\n`);
      options.logger?.info("FIM comparison registered", { contractHash, holes: holes.length, models: request.models.length });
      return await readState(key);
    },

    async run(request) {
      const key = keyOf(request);
      if (running.has(key)) throw new FimComparisonError("This comparison is already running.");
      const state = await readState(key);
      if (!state.contract || state.contractHash !== request.contractHash) throw new FimComparisonError("Register the comparison first; the registered contract is not the one asked for.");
      if (state.results) throw new FimComparisonError("This comparison already has results; a registered comparison runs once.");
      const contract = state.contract;
      const folder = join(folderOf(key), request.contractHash);
      const holesText = await readFile(join(folder, "holes.jsonl"), "utf8");
      const holes = holesText.trim().split("\n").map((line) => JSON.parse(line) as FimHole);
      if (canonicalHash(holes) !== contract.holeSetHash) throw new FimComparisonError("The frozen hole set was changed; register the comparison again.");
      const controller = new AbortController();
      const progress = { controller, done: 0, total: holes.length * contract.models.length };
      running.set(key, progress);
      try {
        const exact: boolean[][] = contract.models.map(() => []);
        const failed = contract.models.map(() => 0);
        const latency = contract.models.map(() => 0);
        const generations: string[] = [];
        for (const [modelIndex, model] of contract.models.entries()) {
          for (const hole of holes) {
            controller.signal.throwIfAborted();
            const started = now();
            let text = "";
            let error: string | undefined;
            try {
              text = await complete(model, hole, contract.format, controller.signal);
            } catch (caught) {
              if (controller.signal.aborted) throw caught;
              error = caught instanceof Error ? caught.message : String(caught);
              failed[modelIndex]! += 1;
            }
            const elapsed = Math.max(0, now() - started);
            latency[modelIndex]! += elapsed;
            exact[modelIndex]!.push(error ? false : fimExactMatch(text, hole.target));
            generations.push(JSON.stringify({ model, holeId: hole.id, text, ...(error ? { error } : {}), latencyMs: elapsed }));
            progress.done += 1;
          }
        }
        const generationsText = `${generations.join("\n")}\n`;
        await atomicWritePrivateTextFile(join(folder, "generations.jsonl"), generationsText);
        const results = scoreFimComparison({
          contract,
          contractHash: request.contractHash,
          holes,
          exact,
          failed,
          latencyMs: latency.map((total) => total / holes.length),
          generationsHash: sha256(generationsText),
          at: now(),
        });
        await atomicWritePrivateTextFile(join(folder, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
        options.logger?.info("FIM comparison finished", { contractHash: request.contractHash, adopt: results.decision.adopt.modelId, changed: results.decision.changed });
      } finally {
        running.delete(key);
      }
      return await readState(key);
    },

    async cancel(request) {
      running.get(keyOf(request))?.controller.abort();
    },
  };
}
