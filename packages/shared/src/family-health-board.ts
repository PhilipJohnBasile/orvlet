import { z } from "zod";

/**
 * Model family health board (row 2918, specs/model-family-health-board-row2918.md). Pure aggregation of three kinds of local
 * files into one page's data: daily trending snapshots (`scripts/trending-model-families.mjs`, schema
 * `orvlet.trending-model-families.v1`), per-checkpoint family receipts (`scripts/n2-family-receipt.mjs`) and comparator receipts
 * (the installed-engines run of row 1451). Nothing here reads files or the network; Main passes the parsed JSON in.
 */
export const REGRESSION_DROP = 0.1;

/** Family from an architecture or repository name, most specific first. Mirrors `FAMILY_RULES` in the trending script. */
const FAMILY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/gpt[_-]?oss/u, "OpenAI gpt-oss"], [/qwen/u, "Qwen"], [/gemma|paligemma/u, "Google Gemma"],
  [/llama|muse/u, "Meta Llama"], [/deepseek/u, "DeepSeek"], [/mistral|ministral|devstral|magistral|mixtral|pixtral|voxtral/u, "Mistral"],
  [/glm|chatglm/u, "GLM"], [/phi/u, "Microsoft Phi"], [/nemotron/u, "NVIDIA Nemotron"], [/granite/u, "IBM Granite"],
  [/olmo/u, "AI2 OLMo"], [/smol/u, "Hugging Face SmolLM"], [/lfm/u, "Liquid LFM"], [/kimi/u, "Moonshot Kimi"],
  [/minimax/u, "MiniMax"], [/minicpm/u, "OpenBMB MiniCPM"], [/hunyuan|hy[34]|hy_v\d/u, "Tencent Hunyuan"], [/ernie/u, "Baidu ERNIE"],
  [/exaone/u, "LG EXAONE"], [/falcon/u, "TII Falcon"], [/internlm|intern_?vl/u, "Shanghai AI Lab InternLM"],
  [/seed|bagel/u, "ByteDance Seed"], [/mimo/u, "Xiaomi MiMo"],
  [/inkling|tml-d24-varloop/u, "Thinking Machines Inkling"], [/bailing|ling|ring/u, "inclusionAI Ling"],
  [/cohere|command|aya/u, "Cohere Command"], [/apertus/u, "Swiss AI Apertus"], [/step/u, "StepFun Step"],
  [/sensenova/u, "SenseNova"], [/olala/u, "OVHai Olala"], [/maxwell/u, "Maxwell"], [/aion/u, "Microsoft Aion"],
];
export function familyOfText(text: string): string | undefined {
  const lower = text.toLowerCase();
  return FAMILY_RULES.find(([rule]) => rule.test(lower))?.[1];
}

const trendingRow = z.object({
  rank: z.number(),
  repo: z.string(),
  family: z.string(),
  modelType: z.string().optional(),
  parametersB: z.number().optional(),
  licence: z.string().optional(),
  trendingScore: z.number().optional(),
  downloads: z.number().optional(),
  fits128GB4bit: z.boolean().optional(),
  engineArchitectureRegistered: z.boolean().optional(),
  engineGGUFArchitectureKnown: z.boolean().optional(),
  repoIsMLX: z.boolean().optional(),
  repoIsGGUF: z.boolean().optional(),
});
export const trendingFeedSchema = z.object({
  schema: z.literal("orvlet.trending-model-families.v1"),
  takenAt: z.string(),
  memoryGB: z.number().optional(),
  pipelines: z.record(z.string(), z.array(trendingRow)),
});
export type TrendingFeed = z.infer<typeof trendingFeedSchema>;

const phase = z.object({ status: z.number().optional(), completionTokens: z.number().optional(), finishReason: z.string().nullable().optional(), content: z.string().optional(), toolCalls: z.array(z.unknown()).optional() }).passthrough();
export const familyReceiptSchema = z.object({
  label: z.string(),
  generatedAt: z.string(),
  mtpDepth: z.number().nullable().optional(),
  host: z.object({ chip: z.string().optional() }).passthrough().optional(),
  model: z.object({ folder: z.string(), configModelType: z.string().nullable().optional(), listed: z.object({ capabilities: z.array(z.string()).optional(), contextTokens: z.number().optional() }).passthrough().optional() }).passthrough(),
  phases: z.object({ load: z.unknown().optional(), chat: phase.optional(), stream: phase.optional(), tool: phase.optional(), bench: z.record(z.string(), z.object({ decodeTokensPerSecond: z.number().optional() }).passthrough()).optional() }).passthrough(),
}).passthrough();
export type FamilyReceiptFeed = z.infer<typeof familyReceiptSchema>;

const stat = z.object({ median: z.number() }).passthrough();
export const comparatorFeedSchema = z.object({
  row: z.number().optional(),
  assembledAt: z.string(),
  cells: z.array(z.object({ lane: z.string(), cell: z.string(), ran: z.boolean().optional(), errors: z.number().optional(), resident: z.object({ decodeTps: stat.optional() }).passthrough().optional() }).passthrough()),
  lanes: z.array(z.object({ lane: z.string(), cell: z.string(), weights: z.array(z.object({ path: z.string() }).passthrough()).optional() }).passthrough()),
}).passthrough();
export type ComparatorFeed = z.infer<typeof comparatorFeedSchema>;

export type FeedKind = "trending" | "receipt" | "comparator";
/** Which kind of feed file a parsed JSON value is, or undefined when it is none of them. */
export function classifyFeedFile(value: unknown): { kind: FeedKind; at: string } | undefined {
  const trending = trendingFeedSchema.safeParse(value);
  if (trending.success) return { kind: "trending", at: trending.data.takenAt };
  const comparator = comparatorFeedSchema.safeParse(value);
  if (comparator.success) return { kind: "comparator", at: comparator.data.assembledAt };
  const receipt = familyReceiptSchema.safeParse(value);
  if (receipt.success) return { kind: "receipt", at: receipt.data.generatedAt };
  return undefined;
}

export interface FamilyCheckpoint {
  readonly repo: string;
  readonly rank: number;
  readonly pipeline: string;
  readonly parametersB?: number;
  readonly licence?: string;
  readonly trendingScore?: number;
  /** Whether the Engine registers this checkpoint's architecture (undefined when the snapshot could not tell). */
  readonly supported?: boolean;
  readonly fits?: boolean;
  readonly formats: readonly string[];
  readonly newSincePrevious: boolean;
}
export interface FamilyWorks {
  readonly label: string;
  readonly checkpoint: string;
  readonly generatedAt: string;
  readonly mtp: boolean;
  readonly chat: boolean;
  readonly stream: boolean;
  readonly tools: boolean;
  readonly reasoning: boolean;
  readonly vision: boolean;
  readonly contextTokens?: number;
  readonly decodeTps?: number;
  readonly chip?: string;
}
export interface FamilySpeed {
  readonly cell: string;
  readonly model: string;
  readonly measuredAt: string;
  readonly orvlet: { readonly lane: string; readonly decodeTps: number };
  readonly versus: ReadonlyArray<{ readonly engine: string; readonly decodeTps: number; readonly ratio: number }>;
}
export interface FamilyRegression {
  readonly family: string;
  readonly kind: "speed" | "check" | "support" | "comparator";
  readonly detail: string;
}
export interface FamilyHealth {
  readonly family: string;
  readonly checkpoints: readonly FamilyCheckpoint[];
  readonly works: readonly FamilyWorks[];
  readonly speed: readonly FamilySpeed[];
  readonly regressions: readonly FamilyRegression[];
}
export interface FamilyHealthBoard {
  readonly trendingDates: readonly string[];
  readonly receiptCount: number;
  readonly comparatorCount: number;
  readonly families: readonly FamilyHealth[];
  readonly regressions: readonly FamilyRegression[];
}

const day = (iso: string) => iso.slice(0, 10);
const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : undefined);

export function receiptWorks(receipt: FamilyReceiptFeed): FamilyWorks {
  const { phases, model } = receipt;
  const capabilities = model.listed?.capabilities ?? [];
  const decode = mean(Object.values(phases.bench ?? {}).flatMap((entry) => (typeof entry.decodeTokensPerSecond === "number" ? [entry.decodeTokensPerSecond] : [])));
  return {
    label: receipt.label,
    checkpoint: model.folder,
    generatedAt: receipt.generatedAt,
    mtp: typeof receipt.mtpDepth === "number" && receipt.mtpDepth > 0,
    chat: phases.chat?.status === 200 && (phases.chat.content ?? "").trim().length > 0,
    stream: phases.stream?.status === 200 && (phases.stream.completionTokens ?? 0) > 0,
    tools: (phases.tool?.toolCalls?.length ?? 0) > 0,
    reasoning: capabilities.includes("reasoning"),
    vision: capabilities.includes("vision"),
    ...(model.listed?.contextTokens ? { contextTokens: model.listed.contextTokens } : {}),
    ...(decode !== undefined ? { decodeTps: decode } : {}),
    ...(receipt.host?.chip ? { chip: receipt.host.chip } : {}),
  };
}

const familyOfReceipt = (receipt: FamilyReceiptFeed) => familyOfText(`${receipt.model.configModelType ?? ""} ${receipt.model.folder} ${receipt.label}`) ?? "Other";

function newestFirst<T>(items: readonly T[], at: (item: T) => string): T[] {
  return [...items].sort((a, b) => at(b).localeCompare(at(a)));
}

/** Pairs of the same checkpoint and MTP setting, newest against the one before it. */
function receiptRegressions(receipts: readonly FamilyReceiptFeed[]): FamilyRegression[] {
  const found: FamilyRegression[] = [];
  const groups = new Map<string, FamilyReceiptFeed[]>();
  for (const receipt of receipts) {
    const key = `${receipt.model.folder}|${receipt.mtpDepth ?? 0}`;
    groups.set(key, [...(groups.get(key) ?? []), receipt]);
  }
  for (const group of groups.values()) {
    const [latest, previous] = newestFirst(group, (item) => item.generatedAt);
    if (!latest || !previous) continue;
    const now = receiptWorks(latest);
    const before = receiptWorks(previous);
    const family = familyOfReceipt(latest);
    const name = `${latest.model.folder}${now.mtp ? " with MTP" : ""}`;
    if (now.decodeTps !== undefined && before.decodeTps !== undefined && now.decodeTps < before.decodeTps * (1 - REGRESSION_DROP)) {
      found.push({ family, kind: "speed", detail: `${name} decodes at ${now.decodeTps.toFixed(1)} tok/s, down ${(100 * (1 - now.decodeTps / before.decodeTps)).toFixed(0)}% from ${before.decodeTps.toFixed(1)} on ${day(previous.generatedAt)}.` });
    }
    for (const check of ["chat", "stream", "tools"] as const) {
      if (before[check] && !now[check]) found.push({ family, kind: "check", detail: `${name}: ${check} passed on ${day(previous.generatedAt)} and fails on ${day(latest.generatedAt)}.` });
    }
  }
  return found;
}

function comparatorSpeed(feed: ComparatorFeed): Array<FamilySpeed & { family: string }> {
  const lanes = new Map(feed.lanes.map((lane) => [`${lane.lane}|${lane.cell}`, lane]));
  const byCell = new Map<string, Array<{ lane: string; tps: number; model: string }>>();
  for (const cell of feed.cells) {
    const tps = cell.resident?.decodeTps?.median;
    if (!cell.ran || (cell.errors ?? 0) > 0 || tps === undefined) continue;
    const path = lanes.get(`${cell.lane}|${cell.cell}`)?.weights?.[0]?.path ?? "";
    const model = path.split("/").filter((part) => part && !part.endsWith(".safetensors")).at(-1) ?? cell.cell;
    byCell.set(cell.cell, [...(byCell.get(cell.cell) ?? []), { lane: cell.lane, tps, model }]);
  }
  const out: Array<FamilySpeed & { family: string }> = [];
  for (const [cell, rows] of byCell) {
    const own = rows.filter((row) => /^orvlet/iu.test(row.lane)).sort((a, b) => b.tps - a.tps)[0];
    if (!own) continue;
    const family = familyOfText(`${own.model} ${cell}`) ?? "Other";
    out.push({
      family, cell, model: own.model, measuredAt: feed.assembledAt,
      orvlet: { lane: own.lane, decodeTps: own.tps },
      versus: rows.filter((row) => !/^orvlet/iu.test(row.lane)).sort((a, b) => b.tps - a.tps).map((row) => ({ engine: row.lane, decodeTps: row.tps, ratio: own.tps / row.tps })),
    });
  }
  return out;
}

export function buildFamilyHealthBoard(input: { trending: readonly TrendingFeed[]; receipts: readonly FamilyReceiptFeed[]; comparators: readonly ComparatorFeed[] }): FamilyHealthBoard {
  const [latest, previous] = newestFirst(input.trending, (item) => item.takenAt);
  const regressions: FamilyRegression[] = [];
  const families = new Map<string, { checkpoints: FamilyCheckpoint[]; works: FamilyWorks[]; speed: FamilySpeed[] }>();
  const slot = (family: string) => {
    if (!families.has(family)) families.set(family, { checkpoints: [], works: [], speed: [] });
    return families.get(family)!;
  };
  const before = new Map<string, z.infer<typeof trendingRow>>();
  for (const rows of Object.values(previous?.pipelines ?? {})) for (const row of rows) before.set(row.repo, row);
  if (latest) {
    for (const [pipeline, rows] of Object.entries(latest.pipelines)) {
      for (const row of rows) {
        const old = before.get(row.repo);
        slot(row.family).checkpoints.push({
          repo: row.repo, rank: row.rank, pipeline,
          ...(row.parametersB !== undefined ? { parametersB: row.parametersB } : {}),
          ...(row.licence ? { licence: row.licence } : {}),
          ...(row.trendingScore !== undefined ? { trendingScore: row.trendingScore } : {}),
          ...(row.engineArchitectureRegistered !== undefined ? { supported: row.engineArchitectureRegistered } : row.engineGGUFArchitectureKnown !== undefined ? { supported: row.engineGGUFArchitectureKnown } : {}),
          ...(row.fits128GB4bit !== undefined ? { fits: row.fits128GB4bit } : {}),
          formats: [...(row.repoIsMLX ? ["MLX"] : []), ...(row.repoIsGGUF ? ["GGUF"] : []), ...(!row.repoIsMLX && !row.repoIsGGUF ? ["safetensors"] : [])],
          newSincePrevious: previous !== undefined && old === undefined,
        });
        if (old?.engineArchitectureRegistered === true && row.engineArchitectureRegistered === false) {
          regressions.push({ family: row.family, kind: "support", detail: `${row.repo} was supported on ${day(previous!.takenAt)} and is not registered in the Engine now.` });
        }
      }
    }
  }
  for (const receipt of input.receipts) slot(familyOfReceipt(receipt)).works.push(receiptWorks(receipt));
  const speeds = input.comparators.flatMap(comparatorSpeed);
  const [latestComparator, olderComparator] = newestFirst(input.comparators, (item) => item.assembledAt);
  for (const speed of speeds.filter((item) => item.measuredAt === latestComparator?.assembledAt)) slot(speed.family).speed.push(speed);
  if (latestComparator && olderComparator) {
    const older = comparatorSpeed(olderComparator);
    for (const speed of comparatorSpeed(latestComparator)) {
      const was = older.find((item) => item.cell === speed.cell && item.family === speed.family);
      if (was && speed.orvlet.decodeTps < was.orvlet.decodeTps * (1 - REGRESSION_DROP)) {
        regressions.push({ family: speed.family, kind: "comparator", detail: `${speed.model} on ${speed.orvlet.lane} dropped to ${speed.orvlet.decodeTps.toFixed(0)} tok/s from ${was.orvlet.decodeTps.toFixed(0)} in the earlier comparison.` });
      }
    }
  }
  regressions.push(...receiptRegressions(input.receipts));
  const board: FamilyHealth[] = [...families.entries()].map(([family, value]) => ({
    family,
    checkpoints: [...value.checkpoints].sort((a, b) => (b.trendingScore ?? 0) - (a.trendingScore ?? 0) || a.rank - b.rank).slice(0, 4),
    works: newestFirst(value.works, (item) => item.generatedAt),
    speed: value.speed,
    regressions: regressions.filter((item) => item.family === family),
  }));
  board.sort((a, b) => b.regressions.length - a.regressions.length || (b.checkpoints[0]?.trendingScore ?? 0) - (a.checkpoints[0]?.trendingScore ?? 0) || a.family.localeCompare(b.family));
  return { trendingDates: [latest, previous].flatMap((item) => (item ? [day(item.takenAt)] : [])), receiptCount: input.receipts.length, comparatorCount: input.comparators.length, families: board, regressions };
}
