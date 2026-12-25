/**
 * Evals tied to runs (Studio S-5, specs/studio.md): the resident Orvlet Engine answers held-out examples as the base model and with a
 * run's adapter over this window's loopback endpoint; both are scored against the reference answers and saved per adapter.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isOrvletEngineBaseUrl, type OrvletEngineEndpoint } from "@orvlet/shared/orvlet-engine";
import { compareRunScores, runEvalRecordSchema, scoreAnswer, type EvaluateAgainstBaseRequest, type RunEvalRecord } from "@orvlet/shared/train-and-export";
import { StudioJsonStore } from "./studioJsonStore.js";
import { parseRlRows } from "./studioAsyncRlRow2821.js";
import { sha256File } from "./trainingData.js";

export interface RunEvalDeps {
  readonly adaptersRoot: string;
  readonly now: () => number;
  readonly resolveModel: (baseModel: string) => Promise<string>;
  readonly engineEndpoint: () => Promise<OrvletEngineEndpoint>;
  readonly fetch?: typeof fetch;
}
const REQUEST_TIMEOUT_MS = 120_000;

export class RunEvals {
  private readonly store: StudioJsonStore<RunEvalRecord>;
  constructor(file: string) {
    this.store = new StudioJsonStore(file, runEvalRecordSchema);
  }

  async list(adapterId?: string): Promise<RunEvalRecord[]> {
    const all = await this.store.load();
    return (adapterId ? all.filter((record) => record.adapterId === adapterId) : all).slice().sort((a, b) => b.at - a.at);
  }

  async run(request: EvaluateAgainstBaseRequest, deps: RunEvalDeps, signal: AbortSignal): Promise<RunEvalRecord> {
    const recordFile = join(deps.adaptersRoot, request.adapterId, ".orvlet-adapter.json");
    const adapter = JSON.parse(await readFile(recordFile, "utf8").catch(() => { throw new Error("This adapter is not in the library."); })) as { baseModel?: string };
    if (typeof adapter.baseModel !== "string") throw new Error("This adapter's record names no base model.");
    const modelId = await deps.resolveModel(adapter.baseModel);
    const rows = parseRlRows(await readFile(request.rowsPath, "utf8")).slice(0, request.count);
    if (rows.length < 2) throw new Error("Comparing needs at least two held-out examples with a prompt and a reference answer.");
    const endpoint = await deps.engineEndpoint();
    if (!isOrvletEngineBaseUrl(endpoint.baseUrl)) throw new Error("Comparing needs this window's local Orvlet Engine.");
    const fetchImpl = deps.fetch ?? fetch;
    const headers = { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" };
    const limit = () => AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    const listing = await fetchImpl(`${endpoint.baseUrl.replace(/\/v1$/u, "")}/lora-adapters`, { headers, signal: limit(), redirect: "error" });
    const entries = (await listing.json().catch(() => [])) as { id?: number; path?: string }[];
    const entry = Array.isArray(entries) ? entries.find((item) => item.path === request.adapterId) : undefined;
    if (!entry || typeof entry.id !== "number") throw new Error("The Engine does not list this adapter. Load it in the Engine first.");
    const answer = async (prompt: string, withAdapter: boolean): Promise<string> => {
      const body: Record<string, unknown> = { model: modelId, messages: [{ role: "user", content: prompt }], max_tokens: request.maxTokens, temperature: 0, stream: false };
      if (withAdapter) body.lora = [{ id: entry.id, scale: 1 }];
      const response = await fetchImpl(`${endpoint.baseUrl}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: limit() });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`The Engine refused an answer (${response.status}).`); }
      const payload = (await response.json()) as { choices?: { message?: { content?: string } }[] };
      return (payload.choices?.[0]?.message?.content ?? "").trim();
    };
    const scored: RunEvalRecord["examples"] = [];
    const pairs: { base: number; adapter: number }[] = [];
    for (const row of rows) {
      const base = await answer(row.prompt, false);
      const tuned = await answer(row.prompt, true);
      const pair = { base: scoreAnswer(base, row.completion), adapter: scoreAnswer(tuned, row.completion) };
      pairs.push(pair);
      if (scored.length < 5) scored.push({ prompt: row.prompt, reference: row.completion, base, adapter: tuned, baseScore: pair.base, adapterScore: pair.adapter });
    }
    const record: RunEvalRecord = {
      id: randomUUID(), at: deps.now(), adapterId: request.adapterId, baseModel: adapter.baseModel,
      rowsSHA256: await sha256File(request.rowsPath), rows: rows.length, ...compareRunScores(pairs), examples: scored,
    };
    await this.store.update((all) => [record, ...all].slice(0, 100));
    return record;
  }
}
