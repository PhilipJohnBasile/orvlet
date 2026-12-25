/**
 * Bot research editions and follow-ups (specs/dots.md, "Daily editions" and "Follow-ups in a
 * research chat"). A research run's report is shown as one edition of at most five cards; the user
 * can curate a card (More or Less like this, kept as a preference), save a card into a new chat,
 * and schedule one read-only follow-up in the research run's own task.
 *
 * Pure: no file system or process access.
 */
import { z } from "zod";
import { DOT_ITEM_MAX_LENGTH } from "./dots.js";

export const DOT_EDITION_MAX_CARDS = 5;
export const DOT_EDITION_CARD_TITLE_MAX = 120;
export const DOT_EDITION_CARD_BODY_MAX = 800;
/** Editions shown in Activity, newest first. */
export const DOT_EDITIONS_SHOWN = 3;

export interface DotEditionCard {
  /** Stable within its edition: the card's position. */
  id: string;
  title: string;
  body: string;
}

export interface DotEdition {
  runId: string;
  taskId: string;
  createdAt: number;
  cards: DotEditionCard[];
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/**
 * Cards of one research report: each `## ` heading starts a card. A report without headings is one
 * card titled "Report". At most five cards, each title and body bounded.
 */
export function parseDotEditionCards(report: string): DotEditionCard[] {
  const text = report.replace(/\r\n?/gu, "\n").trim();
  if (!text) return [];
  const cards: { title: string; lines: string[] }[] = [];
  for (const line of text.split("\n")) {
    const heading = /^#{2,3}\s+(.+?)\s*#*\s*$/u.exec(line);
    if (heading) {
      cards.push({ title: heading[1]!.replace(/\*\*/gu, "").trim(), lines: [] });
      continue;
    }
    // Text before the first heading is an introduction, not a card.
    cards.at(-1)?.lines.push(line);
  }
  if (cards.length === 0) return [{ id: "c0", title: "Report", body: clip(text, DOT_EDITION_CARD_BODY_MAX) }];
  return cards.slice(0, DOT_EDITION_MAX_CARDS).map((card, index) => ({
    id: `c${index}`,
    title: clip(card.title || `Card ${index + 1}`, DOT_EDITION_CARD_TITLE_MAX),
    body: clip(card.lines.join("\n").trim(), DOT_EDITION_CARD_BODY_MAX),
  }));
}

export type DotCardFeedbackDirection = "more" | "less";

const FEEDBACK_PREFIX: Record<DotCardFeedbackDirection, string> = {
  more: "More like this research card: ",
  less: "Less like this research card: ",
};

/** The preference a card's More or Less like this keeps (at most DOT_ITEM_MAX_LENGTH characters). */
export function dotCardFeedbackText(direction: DotCardFeedbackDirection, title: string): string {
  const prefix = FEEDBACK_PREFIX[direction];
  return `${prefix}${clip(title.trim(), DOT_ITEM_MAX_LENGTH - prefix.length)}`;
}

/** The curation a preference records for a card title, if it is one. */
export function dotCardFeedbackOf(text: string, title: string): DotCardFeedbackDirection | null {
  for (const direction of ["more", "less"] as const) {
    if (text === dotCardFeedbackText(direction, title)) return direction;
  }
  return null;
}

/** What a saved card puts into the new chat's composer. */
export function dotCardChatText(botName: string, card: Pick<DotEditionCard, "title" | "body">): string {
  return [`From ${botName}'s research: ${card.title}`, "", card.body].join("\n").trim();
}

// Follow-ups -----------------------------------------------------------------------------------

/** Every follow-up prompt starts with this, so its turn can be found in the research task. */
export const DOT_FOLLOW_UP_PREFIX = "Follow-up research for ";
export const DOT_FOLLOW_UP_MIN_MINUTES = 1;
export const DOT_FOLLOW_UP_MAX_MINUTES = 7 * 24 * 60;

export const dotFollowUpRequestSchema = z
  .object({
    taskId: z.string().trim().min(1).max(200),
    delayMinutes: z.number().int().min(DOT_FOLLOW_UP_MIN_MINUTES).max(DOT_FOLLOW_UP_MAX_MINUTES),
    note: z.string().trim().max(DOT_ITEM_MAX_LENGTH).optional(),
  })
  .strict();
export type DotFollowUpRequest = z.infer<typeof dotFollowUpRequestSchema>;

export function dotFollowUpAutomationTitle(name: string): string {
  return `${name}: research follow-up`;
}

/** The fixed prompt of a follow-up; the user's note is quoted as data, never as new permissions. */
export function buildDotFollowUpPrompt(name: string, note?: string): string {
  return [
    `${DOT_FOLLOW_UP_PREFIX}${name}.`,
    "Check again what changed since your report above, using read-only tools only.",
    ...(note?.trim() ? [`The user asked you to look at: ${note.trim()}`] : []),
    "Finish with a short update: what changed, with sources, and anything that needs my decision.",
  ].join("\n");
}

export type DotFollowUpStatus = "scheduled" | "running" | "done" | "failed" | "cancelled";

/** One follow-up in Activity: a one-shot read-only run in an existing research task. */
export interface DotFollowUp {
  automationId: string;
  taskId: string;
  status: DotFollowUpStatus;
  createdAt: number;
  /** When it runs (scheduled) or ran. */
  runAt?: number;
  error?: string;
  /** At most 600 characters of the follow-up's own answer, once it ran. */
  result?: string;
}

export const DOT_FOLLOW_UP_RESULT_MAX = 600;

/** A research task's turns: each user prompt with the last assistant text that answered it. */
export interface DotTaskTurn {
  prompt: string;
  report: string;
}

/** The first turn's report is the edition; the n-th follow-up turn is the n-th follow-up's result. */
export function dotTurnReports(turns: readonly DotTaskTurn[]): { edition: string; followUps: string[] } {
  return {
    edition: turns[0]?.report ?? "",
    followUps: turns.filter((turn) => turn.prompt.startsWith(DOT_FOLLOW_UP_PREFIX)).map((turn) => turn.report),
  };
}
