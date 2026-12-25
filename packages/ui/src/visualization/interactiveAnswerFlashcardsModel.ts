import { z } from "zod";
import { deckCardInputSchema, deckSourceInputSchema, type DeckCreateInput } from "@orvlet/shared/learning-decks";
import { answerComponentBase as base } from "./interactiveAnswerPrimitives.js";

// Flashcards cards (specs/guided-study.md, "Flashcard decks"). The card practices locally; Save as
// deck is the only action and stores the card's definition through the Local Host.

export const FLASHCARDS_MAX_CARDS = 50;

export const flashcardsComponentSchema = z
  .strictObject({
    ...base,
    type: z.literal("flashcards"),
    sources: z.array(deckSourceInputSchema).max(20).optional(),
    cards: z.array(deckCardInputSchema).min(1).max(FLASHCARDS_MAX_CARDS),
  })
  .superRefine((value, context) => {
    const sources = new Set<string>();
    for (const [index, source] of (value.sources ?? []).entries()) {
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

export type FlashcardsComponent = z.infer<typeof flashcardsComponentSchema>;

export interface FlashcardsState {
  index?: number;
  flipped?: boolean;
  results?: Record<string, "known" | "missed">;
  /** The deck this card was saved as, in this view. */
  savedDeckId?: string;
}

export function normalizeFlashcardsState(component: FlashcardsComponent, state: FlashcardsState | undefined): Required<Omit<FlashcardsState, "savedDeckId">> & { savedDeckId: string | null } {
  const ids = new Set(component.cards.map((card) => card.id));
  const index = Number.isInteger(state?.index) ? Math.max(0, Math.min(component.cards.length, state!.index!)) : 0;
  return {
    index,
    flipped: state?.flipped === true && index < component.cards.length,
    results: Object.fromEntries(
      Object.entries(state?.results ?? {}).filter(([id, value]) => ids.has(id) && (value === "known" || value === "missed")),
    ),
    savedDeckId: typeof state?.savedDeckId === "string" ? state.savedDeckId : null,
  };
}

/** The deck a Save sends: exactly the card's definition. */
export function flashcardsDeckInput(component: FlashcardsComponent): DeckCreateInput {
  return { title: component.title, sources: component.sources ?? [], cards: component.cards };
}
