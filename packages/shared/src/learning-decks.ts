/**
 * Saved flashcard decks (specs/guided-study.md, "Flashcard decks"). Pure: the deck file format, the
 * input a save or edit carries, bounds, the seeded shuffle and practice progress. The Local Host owns
 * the files and checks the sources against the project.
 */
import { z } from "zod";

export const DECK_MAX_CARDS = 200;
export const DECK_MAX_SOURCES = 20;
export const DECK_CARD_TEXT_MAX_CHARS = 1_000;
export const DECK_QUOTE_MAX_CHARS = 300;
export const DECK_TITLE_MAX_CHARS = 120;
export const DECKS_PER_TASK_MAX = 50;
export const DECK_SOURCE_MAX_BYTES = 5 * 1024 * 1024;

const ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;
export const deckItemIdSchema = z.string().regex(ID);
export const deckIdSchema = z.string().regex(/^deck-[a-z0-9]{8,32}$/u);

const oneLine = (max: number) =>
  z
    .string()
    .transform((value) => value.replace(/[\s\p{Cc}]+/gu, " ").trim())
    .pipe(z.string().min(1).max(max));
const cardText = z
  .string()
  .transform((value) => value.replace(/\r\n?/gu, "\n").trim())
  .pipe(z.string().min(1).max(DECK_CARD_TEXT_MAX_CHARS));

/** A workspace-relative path: no absolute paths, `..`, backslashes or empty segments. */
export const deckSourcePathSchema = z
  .string()
  .max(500)
  .refine(
    (value) =>
      value.length > 0 &&
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !/^[a-zA-Z]:/u.test(value) &&
      value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
    "A source is a relative path inside the project.",
  );

export const deckSourceInputSchema = z.strictObject({
  id: deckItemIdSchema,
  label: oneLine(DECK_TITLE_MAX_CHARS),
  path: deckSourcePathSchema,
});

export const deckCardInputSchema = z.strictObject({
  id: deckItemIdSchema,
  front: cardText,
  back: cardText,
  source: deckItemIdSchema.optional(),
  quote: z.string().transform((value) => value.replace(/[\s\p{Cc}]+/gu, " ").trim()).pipe(z.string().min(1).max(DECK_QUOTE_MAX_CHARS)).optional(),
});
export type DeckCardInput = z.infer<typeof deckCardInputSchema>;

/** What "Save as deck" sends: the card's definition. Every cited source must be listed. */
export const deckCreateInputSchema = z
  .strictObject({
    title: oneLine(DECK_TITLE_MAX_CHARS),
    sources: z.array(deckSourceInputSchema).max(DECK_MAX_SOURCES),
    cards: z.array(deckCardInputSchema).min(1).max(DECK_MAX_CARDS),
  })
  .superRefine((value, context) => {
    const sources = new Set<string>();
    for (const [index, source] of value.sources.entries()) {
      if (sources.has(source.id)) context.addIssue({ code: "custom", path: ["sources", index, "id"], message: "Duplicate source ID." });
      sources.add(source.id);
    }
    const cards = new Set<string>();
    for (const [index, card] of value.cards.entries()) {
      if (cards.has(card.id)) context.addIssue({ code: "custom", path: ["cards", index, "id"], message: "Duplicate card ID." });
      cards.add(card.id);
      if (card.source !== undefined && !sources.has(card.source))
        context.addIssue({ code: "custom", path: ["cards", index, "source"], message: "A card cites a source that is not listed." });
      if (card.quote !== undefined && card.source === undefined)
        context.addIssue({ code: "custom", path: ["cards", index, "quote"], message: "A quote needs its source." });
    }
  });
export type DeckCreateInput = z.infer<typeof deckCreateInputSchema>;

export const deckOutcomeSchema = z.enum(["known", "missed"]);
export type DeckOutcome = z.infer<typeof deckOutcomeSchema>;

const deckSourceSchema = z.strictObject({
  id: deckItemIdSchema,
  label: z.string().min(1).max(DECK_TITLE_MAX_CHARS),
  path: deckSourcePathSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  size: z.number().int().min(0).max(DECK_SOURCE_MAX_BYTES),
});
export type DeckSource = z.infer<typeof deckSourceSchema>;

const deckCardSchema = z.strictObject({
  id: deckItemIdSchema,
  front: z.string().min(1).max(DECK_CARD_TEXT_MAX_CHARS),
  back: z.string().min(1).max(DECK_CARD_TEXT_MAX_CHARS),
  source: deckItemIdSchema.optional(),
  quote: z.string().min(1).max(DECK_QUOTE_MAX_CHARS).optional(),
});
export type DeckCard = z.infer<typeof deckCardSchema>;

export const deckReminderSchema = z.strictObject({
  automationId: z.string().min(1).max(200),
  cron: z.string().min(1).max(120),
});

export const deckFileSchema = z
  .strictObject({
    version: z.literal(1),
    id: deckIdSchema,
    owner: z.strictObject({ workspaceKey: z.string().min(1).max(4_096), workspacePath: z.string().min(1).max(4_096), taskId: z.string().min(1).max(200) }),
    title: z.string().min(1).max(DECK_TITLE_MAX_CHARS),
    sources: z.array(deckSourceSchema).max(DECK_MAX_SOURCES),
    cards: z.array(deckCardSchema).max(DECK_MAX_CARDS),
    progress: z.strictObject({
      /** Card ids in practice order; the position is the next card to show. */
      order: z.array(deckItemIdSchema).max(DECK_MAX_CARDS),
      position: z.number().int().min(0),
      results: z.record(deckItemIdSchema, deckOutcomeSchema),
      /** Set by Shuffle; absent means the deck's own order. */
      shuffleSeed: z.number().int().min(1).max(0xffff_ffff).optional(),
      practicedAt: z.number().int().positive().optional(),
    }),
    reminder: deckReminderSchema.optional(),
    createdAt: z.number().int().positive(),
    updatedAt: z.number().int().positive(),
  })
  .superRefine((value, context) => {
    const sources = new Set(value.sources.map((source) => source.id));
    const cards = new Set(value.cards.map((card) => card.id));
    if (cards.size !== value.cards.length) context.addIssue({ code: "custom", path: ["cards"], message: "Duplicate card ID." });
    if (value.cards.some((card) => card.source !== undefined && !sources.has(card.source)))
      context.addIssue({ code: "custom", path: ["cards"], message: "A card cites a missing source." });
    if (value.progress.order.some((id) => !cards.has(id)) || new Set(value.progress.order).size !== value.progress.order.length)
      context.addIssue({ code: "custom", path: ["progress", "order"], message: "The practice order names unknown cards." });
  });
export type DeckFile = z.infer<typeof deckFileSchema>;

/** A source as the deck view reports it: whether the project file still matches what was saved. */
export type DeckSourceStatus = "ok" | "changed" | "missing";

export interface DeckView {
  id: string;
  title: string;
  sources: Array<{ id: string; label: string; path: string; status: DeckSourceStatus }>;
  /** A card citing a missing source carries no quote (the excerpt is withheld). */
  cards: Array<{ id: string; front: string; back: string; source?: string; quote?: string; sourceStatus?: DeckSourceStatus }>;
  progress: {
    order: string[];
    position: number;
    results: Record<string, DeckOutcome>;
    shuffled: boolean;
    known: number;
    missed: number;
    practicedAt?: number;
  };
  reminder?: { automationId: string; cron: string; state: "active" | "paused" | "gone" };
  createdAt: number;
  updatedAt: number;
}

export interface DeckSummary {
  id: string;
  title: string;
  cards: number;
  known: number;
  missed: number;
  updatedAt: number;
}

/** Deterministic 32-bit generator (mulberry32) for a reproducible, resumable shuffle. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function shuffledOrder(ids: readonly string[], seed: number): string[] {
  const order = [...ids];
  const next = generator(seed);
  for (let index = order.length - 1; index > 0; index--) {
    const swap = Math.floor(next() * (index + 1));
    [order[index], order[swap]] = [order[swap]!, order[index]!];
  }
  return order;
}

/** Keeps the practice order consistent after cards were added or deleted: known order first, new cards last. */
export function reconcileDeckProgress(deck: DeckFile): DeckFile["progress"] {
  const ids = deck.cards.map((card) => card.id);
  const present = new Set(ids);
  const kept = deck.progress.order.filter((id) => present.has(id));
  const keptSet = new Set(kept);
  const order = [...kept, ...ids.filter((id) => !keptSet.has(id))];
  const results = Object.fromEntries(Object.entries(deck.progress.results).filter(([id]) => present.has(id)));
  const removedBefore = deck.progress.order.slice(0, deck.progress.position).filter((id) => !present.has(id)).length;
  const position = Math.min(order.length, Math.max(0, deck.progress.position - removedBefore));
  return { ...deck.progress, order, results, position };
}

export function deckSummary(deck: DeckFile): DeckSummary {
  const outcomes = Object.values(deck.progress.results);
  return {
    id: deck.id,
    title: deck.title,
    cards: deck.cards.length,
    known: outcomes.filter((outcome) => outcome === "known").length,
    missed: outcomes.filter((outcome) => outcome === "missed").length,
    updatedAt: deck.updatedAt,
  };
}

/** The text an explicitly scheduled practice reminder sends into the deck's own task. */
export function deckReminderPrompt(deck: Pick<DeckFile, "id" | "title" | "cards">): string {
  return [
    `Scheduled flashcard practice reminder: deck "${deck.title}" (${deck.cards.length} cards, ${deck.id}).`,
    "Reply with one short sentence reminding me to practice it from the task menu (Advanced, Flashcard decks). The deck's cards stay on my computer and are not part of this message.",
  ].join(" ");
}
