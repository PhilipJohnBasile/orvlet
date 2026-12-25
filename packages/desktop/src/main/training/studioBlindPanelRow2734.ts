/**
 * The three-arm blind panel (row 2734, specs/model-studio-blind-panel-row2734.md). The resident Orvlet Engine writes the
 * base, prompted-base and adapter answers for held-out prompts over this window's loopback endpoint; the labels are
 * shuffled per prompt and the arm mapping stays in the main process until the person has submitted their ranking. A panel
 * that passes the gate writes `shipped` into the adapter's record; one that fails removes a previous `shipped`.
 */
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isOrvletEngineBaseUrl, type OrvletEngineEndpoint } from "@orvlet/shared/orvlet-engine";
import {
  blindPanelRecordSchema,
  blindPanelView,
  judgePanel,
  shuffleArms,
  type BlindPanelRecord,
  type StartBlindPanelRequest,
  type SubmitBlindPanelRequest,
} from "@orvlet/shared/train-and-export";
import { StudioJsonStore } from "./studioJsonStore.js";

export interface BlindPanelDeps {
  readonly adaptersRoot: string;
  readonly now: () => number;
  /** The Engine model id for an adapter's base model, or a refusal when it is not installed. */
  readonly resolveModel: (baseModel: string) => Promise<string>;
  readonly engineEndpoint: () => Promise<OrvletEngineEndpoint>;
  readonly fetch?: typeof fetch;
}
const REQUEST_TIMEOUT_MS = 120_000;

export function parsePanelPrompts(text: string, count: number): string[] {
  const prompts: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || prompts.length >= count) continue;
    try {
      const value = JSON.parse(line) as { prompt?: unknown; messages?: { role?: string; content?: unknown }[] };
      const user = value.messages?.find((message) => message.role === "user")?.content;
      const prompt = typeof value.prompt === "string" ? value.prompt : user;
      if (typeof prompt === "string" && prompt.trim()) prompts.push(prompt.trim());
    } catch { /* not a prompt row */ }
  }
  return prompts;
}

export class BlindPanelRunner {
  private readonly store: StudioJsonStore<BlindPanelRecord>;

  constructor(file: string) {
    this.store = new StudioJsonStore(file, blindPanelRecordSchema);
  }

  /** Saved panels as the person may see them: label mapping hidden until judged. */
  async list(): Promise<BlindPanelRecord[]> {
    return (await this.store.load()).map(blindPanelView);
  }

  async start(request: StartBlindPanelRequest, deps: BlindPanelDeps, signal: AbortSignal): Promise<BlindPanelRecord> {
    const recordFile = join(deps.adaptersRoot, request.adapterId, ".orvlet-adapter.json");
    const adapter = JSON.parse(await readFile(recordFile, "utf8").catch(() => { throw new Error("This adapter is not in the library."); })) as { baseModel?: string };
    if (typeof adapter.baseModel !== "string") throw new Error("This adapter's record names no base model.");
    const modelId = await deps.resolveModel(adapter.baseModel);
    const prompts = parsePanelPrompts(await readFile(request.promptsPath, "utf8"), request.count);
    if (prompts.length < 2) throw new Error("The panel needs at least two held-out prompts.");
    const endpoint = await deps.engineEndpoint();
    if (!isOrvletEngineBaseUrl(endpoint.baseUrl)) throw new Error("The panel needs this window's local Orvlet Engine.");
    const fetchImpl = deps.fetch ?? fetch;
    const headers = { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" };
    const limit = () => AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    const listing = await fetchImpl(`${endpoint.baseUrl.replace(/\/v1$/u, "")}/lora-adapters`, { headers, signal: limit(), redirect: "error" });
    const entries = (await listing.json().catch(() => [])) as { id?: number; path?: string }[];
    const entry = Array.isArray(entries) ? entries.find((item) => item.path === request.adapterId) : undefined;
    if (!entry || typeof entry.id !== "number") throw new Error("The Engine does not list this adapter. Load it in the Engine first.");
    const generate = async (prompt: string, arm: "base" | "prompted_base" | "adapter"): Promise<string> => {
      const messages = arm === "prompted_base" ? [{ role: "system", content: request.promptedSystem }, { role: "user", content: prompt }] : [{ role: "user", content: prompt }];
      const body: Record<string, unknown> = { model: modelId, messages, max_tokens: request.maxTokens, temperature: 0, stream: false };
      if (arm === "adapter") body.lora = [{ id: entry.id, scale: 1 }];
      const response = await fetchImpl(`${endpoint.baseUrl}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: limit() });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`The Engine refused a panel answer (${response.status}).`); }
      const payload = (await response.json()) as { choices?: { message?: { content?: string } }[] };
      return (payload.choices?.[0]?.message?.content ?? "").trim();
    };
    const items: BlindPanelRecord["items"] = [];
    for (const [index, prompt] of prompts.entries()) {
      const answers = { base: await generate(prompt, "base"), prompted_base: await generate(prompt, "prompted_base"), adapter: await generate(prompt, "adapter") };
      const arms = shuffleArms(request.seed, index);
      items.push({ promptId: `p${index + 1}`, prompt, answers: { A: answers[arms.A], B: answers[arms.B], C: answers[arms.C] }, arms });
    }
    const record: BlindPanelRecord = { id: randomUUID(), at: deps.now(), adapterId: request.adapterId, baseModel: adapter.baseModel, promptedSystem: request.promptedSystem, state: "awaiting_judgement", items };
    await this.store.update((all) => [record, ...all].slice(0, 50));
    return blindPanelView(record);
  }

  async submit(request: SubmitBlindPanelRequest, deps: Pick<BlindPanelDeps, "adaptersRoot" | "now">): Promise<BlindPanelRecord> {
    const panel = (await this.store.load()).find((item) => item.id === request.panelId);
    if (!panel) throw new Error("This panel does not exist.");
    if (panel.state !== "awaiting_judgement") throw new Error("This panel was already judged.");
    const result = judgePanel(panel, request.judgements);
    const judgedAt = deps.now();
    const judged: BlindPanelRecord = { ...panel, state: "judged", result, judgedAt };
    await this.store.update((all) => all.map((item) => (item.id === panel.id ? judged : item)));
    const file = join(deps.adaptersRoot, panel.adapterId, ".orvlet-adapter.json");
    const adapter = JSON.parse(await readFile(file, "utf8").catch(() => "{}")) as Record<string, unknown>;
    if (Object.keys(adapter).length > 0) {
      if (result.canShip) adapter.shipped = { at: judgedAt, panel: panel.id, averageRank: result.averageRank, prompts: result.prompts };
      else delete adapter.shipped;
      adapter.lastBlindPanel = { at: judgedAt, panel: panel.id, canShip: result.canShip, reason: result.reason };
      const staging = `${file}.${randomUUID()}.partial`;
      await writeFile(staging, `${JSON.stringify(adapter, null, 1)}\n`, { mode: 0o600 });
      await rename(staging, file);
    }
    return judged;
  }
}
