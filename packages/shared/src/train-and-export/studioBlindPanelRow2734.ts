import { z } from "zod";
import { evaluateThreeArmPanel, type PanelArm, type PanelResult } from "../adapter-blind-panel.js";

/**
 * The three-arm blind panel as a Model Studio step (row 2734, specs/model-studio-blind-panel-row2734.md). The Orvlet Engine
 * answers each held-out prompt three ways (the base model, the base model with a written system prompt, and the base model
 * with the adapter); the answers are shown to the person under shuffled labels A, B and C, who ranks them and marks any
 * invented facts. Only a panel that ranks the adapter above the prompted base with zero fabrications marks it shipped.
 * Pure: schemas, the label shuffle and the label-to-arm mapping.
 */
export const BLIND_PANEL_LABELS = ["A", "B", "C"] as const;
export type PanelLabel = (typeof BLIND_PANEL_LABELS)[number];
const adapterId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
const byLabel = <T extends z.ZodTypeAny>(value: T) => z.strictObject({ A: value, B: value, C: value });

export const blindPanelRequestSchemas = [
  z.strictObject({
    op: z.literal("startBlindPanel"),
    adapterId,
    /** JSONL of held-out prompts (`{prompt}` or `{messages}` with a user turn); the first `count` are used. */
    promptsPath: z.string().min(1).max(4096).startsWith("/"),
    /** What the prompted-base arm is told: the best written instructions the base model alone can get. */
    promptedSystem: z.string().trim().min(1).max(4000),
    count: z.number().int().min(2).max(12).default(6),
    maxTokens: z.number().int().min(8).max(512).default(160),
    seed: z.number().int().min(0).max(4_294_967_295).default(11),
  }),
  z.strictObject({ op: z.literal("listBlindPanels") }),
  z.strictObject({
    op: z.literal("submitBlindPanel"),
    panelId: z.string().uuid(),
    judgements: z
      .array(z.strictObject({ promptId: z.string().min(1).max(64), ranks: byLabel(z.number().int().min(1).max(3)), fabrications: byLabel(z.number().int().min(0).max(20)) }))
      .min(1)
      .max(12),
  }),
] as const;
export type StartBlindPanelRequest = z.infer<(typeof blindPanelRequestSchemas)[0]>;
export type SubmitBlindPanelRequest = z.infer<(typeof blindPanelRequestSchemas)[2]>;

const armSchema = z.enum(["base", "prompted_base", "adapter"]);
export const blindPanelRecordSchema = z.object({
  id: z.string().uuid(),
  at: z.number(),
  adapterId,
  baseModel: z.string(),
  promptedSystem: z.string(),
  state: z.enum(["awaiting_judgement", "judged", "failed"]),
  error: z.string().optional(),
  items: z.array(
    z.object({
      promptId: z.string(),
      prompt: z.string(),
      /** The three answers under their shuffled labels. */
      answers: byLabel(z.string()),
      /** Which arm wrote each label. Held back from the person until the panel is judged. */
      arms: byLabel(armSchema).optional(),
    }),
  ),
  result: z
    .object({
      averageRank: z.object({ base: z.number(), prompted_base: z.number(), adapter: z.number() }),
      adapterFabrications: z.number(),
      prompts: z.number(),
      canShip: z.boolean(),
      reason: z.string(),
    })
    .optional(),
  judgedAt: z.number().optional(),
});
export type BlindPanelRecord = z.infer<typeof blindPanelRecordSchema>;

/** A small seeded generator so a panel's labels are reproducible from its seed. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Which arm each label shows for one prompt: a seeded shuffle, different for every prompt. */
export function shuffleArms(seed: number, index: number): Record<PanelLabel, PanelArm> {
  const arms: PanelArm[] = ["base", "prompted_base", "adapter"];
  const random = mulberry32(seed * 7919 + index * 104_729 + 1);
  for (let i = arms.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [arms[i], arms[j]] = [arms[j]!, arms[i]!];
  }
  return { A: arms[0]!, B: arms[1]!, C: arms[2]! };
}

/** Maps label-keyed judgements back to arms and runs the gate. Ranks must be a 1-2-3 ordering of the three labels. */
export function judgePanel(record: Pick<BlindPanelRecord, "items">, judgements: SubmitBlindPanelRequest["judgements"]): PanelResult {
  const mapped = record.items.map((item) => {
    const judgement = judgements.find((entry) => entry.promptId === item.promptId);
    if (!judgement) throw new Error("Rank every prompt of the panel before submitting.");
    if (!item.arms) throw new Error("This panel has no label mapping.");
    const ranks = BLIND_PANEL_LABELS.map((label) => judgement.ranks[label]).sort();
    if (ranks.join() !== "1,2,3") throw new Error("Give the three answers of each prompt ranks 1, 2 and 3 once each.");
    const arms = item.arms;
    const out = { ranks: {} as Record<PanelArm, number>, fabrications: {} as Record<PanelArm, number> };
    for (const label of BLIND_PANEL_LABELS) {
      out.ranks[arms[label]] = judgement.ranks[label];
      out.fabrications[arms[label]] = judgement.fabrications[label];
    }
    return { promptId: item.promptId, ...out };
  });
  return evaluateThreeArmPanel(mapped);
}

/** What the person may see: the arms stay hidden until the panel is judged. */
export function blindPanelView(record: BlindPanelRecord): BlindPanelRecord {
  if (record.state === "judged") return record;
  return { ...record, items: record.items.map(({ arms: _arms, ...item }) => item) };
}

export function describeBlindPanel(record: BlindPanelRecord): string[] {
  if (record.state === "failed") return [record.error ?? "The panel failed."];
  if (!record.result) return [`${record.items.length} prompts are waiting for your ranking. Which model wrote which answer is hidden until you submit.`];
  const r = record.result;
  return [
    `Average rank (1 is best): adapter ${r.averageRank.adapter.toFixed(2)}, prompted base ${r.averageRank.prompted_base.toFixed(2)}, base ${r.averageRank.base.toFixed(2)}.`,
    `Adapter fabrications: ${r.adapterFabrications}.`,
    r.canShip ? `Shipped: ${r.reason}` : `Not shipped: ${r.reason}`,
  ];
}
