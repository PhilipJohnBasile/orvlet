/**
 * Verifier-gated rejection-sampling data (row 2742, specs/model-studio-verified-data-row2742.md): candidates come from the
 * selected local chat model through this window's Engine, the hard gate and score come from the shared module, and the
 * result is written as ready-to-train JSONL beside a report of every candidate.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildSftDataset } from "@orvlet/shared/rejection-sampling-sft";
import { groundingChatRow, verifiedDataRecordSchema, verifyCandidate, type BuildVerifiedDataRequest, type VerifiedDataRecord } from "@orvlet/shared/train-and-export";
import { StudioJsonStore } from "./studioJsonStore.js";
import type { SyntheticTrainingTextGenerator } from "./syntheticRecipeStoreV153Row1421.js";

const readRows = async (path: string): Promise<Record<string, unknown>[]> =>
  (await readFile(path, "utf8")).split("\n").flatMap((line) => { try { const value = line.trim() ? JSON.parse(line) : undefined; return value && typeof value === "object" ? [value as Record<string, unknown>] : []; } catch { return []; } });
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

export class VerifiedDataBuilder {
  private readonly store: StudioJsonStore<VerifiedDataRecord>;
  private active = false;

  constructor(file: string, private readonly root: string, private readonly generator: SyntheticTrainingTextGenerator, private readonly now: () => number) {
    this.store = new StudioJsonStore(file, verifiedDataRecordSchema);
  }

  list(): Promise<VerifiedDataRecord[]> { return this.store.load(); }

  async build(request: BuildVerifiedDataRequest, modelId: string, signal: AbortSignal): Promise<VerifiedDataRecord> {
    if (this.active) throw new Error("A verified-data build is already running.");
    const rows = (await readRows(request.briefsPath)).flatMap((row) => { const brief = text(row.brief) ?? text(row.prompt); return brief ? [{ brief, reference: text(row.reference) ?? text(row.completion) }] : []; });
    if (rows.length === 0) throw new Error("The briefs file has no {brief} rows.");
    if (rows.length > 200) throw new Error("Use at most 200 briefs per build.");
    const grounding = request.groundingPath ? (await readRows(request.groundingPath)).flatMap((row) => { const question = text(row.question); const gold = text(row.gold); return question && gold ? [{ question, gold }] : []; }) : [];
    this.active = true;
    try {
      const references = new Map(rows.map((row) => [row.brief, row.reference]));
      let candidates = 0;
      let passing = 0;
      const dataset = await buildSftDataset({
        briefs: rows.map((row) => row.brief),
        samples: request.samples,
        sample: async (brief) => (await this.generator.generate({ modelId, systemPrompt: "Answer the request directly and briefly.", prompt: brief, maxOutputTokens: request.maxTokens, temperature: request.temperature, signal })).text,
        verify: (brief, output) => { const verdict = verifyCandidate(output, references.get(brief), request.gate); candidates += 1; if (verdict.passesGate) passing += 1; return verdict; },
        records: grounding,
      });
      const id = randomUUID();
      const directory = join(this.root, request.name);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const sftRows = dataset.sft.map((record) => ({ messages: [{ role: "user", content: record.brief }, { role: "assistant", content: record.target }] }));
      const groundingRows = dataset.grounding.map(groundingChatRow);
      const lines = (items: unknown[]) => items.map((item) => JSON.stringify(item)).join("\n") + (items.length ? "\n" : "");
      await writeFile(join(directory, "sft.jsonl"), lines(sftRows));
      await writeFile(join(directory, "grounding.jsonl"), lines(dataset.grounding));
      await writeFile(join(directory, "train.jsonl"), lines([...sftRows, ...groundingRows]));
      await writeFile(join(directory, "report.json"), JSON.stringify({ model: modelId, gate: request.gate, samples: request.samples, sft: dataset.sft, dropped: dataset.dropped, sha256: createHash("sha256").update(lines([...sftRows, ...groundingRows])).digest("hex") }, null, 1));
      const record: VerifiedDataRecord = { id, at: this.now(), name: request.name, model: modelId, briefs: rows.length, samples: request.samples, candidates, passing, kept: dataset.sft.length, groundingPairs: dataset.grounding.length, dropped: dataset.dropped.map((item) => ({ brief: item.brief.slice(0, 300), reason: item.reason })).slice(0, 200), directory };
      await this.store.update((all) => [record, ...all.filter((item) => item.name !== request.name)].slice(0, 30));
      return record;
    } finally {
      this.active = false;
    }
  }
}
