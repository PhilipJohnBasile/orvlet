// Saved flashcard decks on the Local Host (specs/guided-study.md, "Flashcard decks"): ownership by
// task, source checks inside the project, practice progress and the reminder in the existing scheduler.
import { createHash, randomBytes, randomInt } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import {
  DECK_SOURCE_MAX_BYTES,
  DECKS_PER_TASK_MAX,
  DECK_TITLE_MAX_CHARS,
  deckCardInputSchema,
  deckCreateInputSchema,
  deckItemIdSchema,
  deckOutcomeSchema,
  deckReminderPrompt,
  deckSummary,
  reconcileDeckProgress,
  shuffledOrder,
  type DeckFile,
  type DeckSourceStatus,
  type DeckView,
} from "@orvlet/shared/learning-decks";
import type { DeckRef, ILearningService, LearningTaskRef } from "./learning.js";
import type { DeckStore } from "./deckStore.js";

export class DeckRequestError extends Error {}

/** The existing automation scheduler (specs/scheduled-tasks.md); the deck keeps only the id. */
export interface DeckReminderPort {
  create(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    targetTaskId: string;
    title: string;
    cronExpr: string;
    prompt: string;
  }): Promise<{ automationId: string }>;
  setEnabled(params: { workspacePath: string; workspaceIdentity?: string; automationId: string; enabled: boolean }): Promise<void>;
  delete(params: { workspacePath: string; workspaceIdentity?: string; automationId: string }): Promise<void>;
  /** Enabled state by id for the workspace's automations. */
  list(params: { workspacePath: string; workspaceIdentity?: string }): Promise<Array<{ automationId: string; enabled: boolean }>>;
}

export interface DeckServiceOptions {
  decks: DeckStore;
  reminders?: DeckReminderPort;
  now?: () => number;
}

type DeckMethods = Pick<
  ILearningService,
  | "listDecks"
  | "getDeck"
  | "createDeck"
  | "renameDeck"
  | "saveDeckCard"
  | "deleteDeckCard"
  | "removeDeckSource"
  | "recordDeckPractice"
  | "shuffleDeck"
  | "restartDeckPractice"
  | "deleteDeck"
  | "scheduleDeckReminder"
  | "setDeckReminderPaused"
  | "cancelDeckReminder"
>;

const NOT_FOUND = "There is no such deck in this task.";

function requireLocalRef(ref: LearningTaskRef): { workspacePath: string; workspaceIdentity?: string; workspaceKey: string; taskId: string } {
  if (!ref || typeof ref.workspacePath !== "string" || !ref.workspacePath.trim())
    throw new DeckRequestError("A project is required.");
  if (typeof ref.taskId !== "string" || !ref.taskId.trim() || ref.taskId.length > 200) throw new DeckRequestError("A task is required.");
  const identity = typeof ref.workspaceIdentity === "string" ? ref.workspaceIdentity.trim() : "";
  if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)))
    throw new DeckRequestError("Flashcard decks are available for local projects only.");
  return {
    workspacePath: ref.workspacePath,
    ...(identity ? { workspaceIdentity: identity } : {}),
    workspaceKey: identity || ref.workspacePath,
    taskId: ref.taskId,
  };
}

function owns(deck: DeckFile | null, ref: { workspaceKey: string; taskId: string }): deck is DeckFile {
  return deck !== null && deck.owner.workspaceKey === ref.workspaceKey && deck.owner.taskId === ref.taskId;
}

/** Reads a source file inside the project; null when it is missing, outside, not a file or too large. */
async function readSource(workspacePath: string, relativePath: string): Promise<{ sha256: string; size: number } | null> {
  try {
    const root = await realpath(workspacePath);
    const target = await realpath(join(root, relativePath));
    if (!target.startsWith(root + sep)) return null;
    const info = await lstat(target);
    if (!info.isFile() || info.size > DECK_SOURCE_MAX_BYTES) return null;
    const bytes = await readFile(target);
    return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.byteLength };
  } catch {
    return null;
  }
}

function zodMessage(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  const issue = error.issues[0];
  const path = issue?.path.map(String).join(".");
  return `The deck is not valid${path ? ` at ${path}` : ""}: ${issue?.message ?? "invalid"}`.replace(/\.?$/u, ".");
}

export function createDeckService(options: DeckServiceOptions): DeckMethods {
  const now = options.now ?? Date.now;

  async function view(deck: DeckFile): Promise<DeckView> {
    const statuses = new Map<string, DeckSourceStatus>();
    for (const source of deck.sources) {
      const current = await readSource(deck.owner.workspacePath, source.path);
      statuses.set(source.id, !current ? "missing" : current.sha256 === source.sha256 ? "ok" : "changed");
    }
    let reminder: DeckView["reminder"];
    if (deck.reminder) {
      const known = options.reminders
        ? await options.reminders
            .list({ workspacePath: deck.owner.workspacePath, ...(deck.owner.workspaceKey !== deck.owner.workspacePath ? { workspaceIdentity: deck.owner.workspaceKey } : {}) })
            .catch(() => null)
        : null;
      const entry = known?.find((automation) => automation.automationId === deck.reminder!.automationId);
      reminder = { ...deck.reminder, state: !known ? "active" : !entry ? "gone" : entry.enabled ? "active" : "paused" };
    }
    const outcomes = Object.values(deck.progress.results);
    return {
      id: deck.id,
      title: deck.title,
      sources: deck.sources.map((source) => ({ id: source.id, label: source.label, path: source.path, status: statuses.get(source.id)! })),
      cards: deck.cards.map((card) => {
        const status = card.source ? statuses.get(card.source) : undefined;
        return {
          id: card.id,
          front: card.front,
          back: card.back,
          ...(card.source ? { source: card.source, sourceStatus: status! } : {}),
          // A deleted or moved source's excerpt is withheld; the card text stays the learner's.
          ...(card.quote && status !== "missing" ? { quote: card.quote } : {}),
        };
      }),
      progress: {
        order: deck.progress.order,
        position: deck.progress.position,
        results: deck.progress.results,
        shuffled: deck.progress.shuffleSeed !== undefined,
        known: outcomes.filter((outcome) => outcome === "known").length,
        missed: outcomes.filter((outcome) => outcome === "missed").length,
        ...(deck.progress.practicedAt ? { practicedAt: deck.progress.practicedAt } : {}),
      },
      ...(reminder ? { reminder } : {}),
      createdAt: deck.createdAt,
      updatedAt: deck.updatedAt,
    };
  }

  async function change(ref: DeckRef, edit: (deck: DeckFile, scope: ReturnType<typeof requireLocalRef>) => Promise<DeckFile> | DeckFile): Promise<DeckView> {
    const scope = requireLocalRef(ref);
    if (typeof ref.deckId !== "string") throw new DeckRequestError(NOT_FOUND);
    const next = await options.decks.update(ref.deckId, async (current) => {
      if (!owns(current, scope)) throw new DeckRequestError(NOT_FOUND);
      const edited = await edit(current, scope);
      return { ...edited, progress: reconcileDeckProgress(edited), updatedAt: Math.max(now(), current.updatedAt) };
    });
    return view(next!);
  }

  const reminderTarget = (deck: DeckFile) => ({
    workspacePath: deck.owner.workspacePath,
    ...(deck.owner.workspaceKey !== deck.owner.workspacePath ? { workspaceIdentity: deck.owner.workspaceKey } : {}),
  });

  return {
    async listDecks(ref) {
      const scope = requireLocalRef(ref);
      const { decks, damaged } = await options.decks.list();
      return {
        decks: decks
          .filter((deck) => owns(deck, scope))
          .map(deckSummary)
          .sort((left, right) => right.updatedAt - left.updatedAt),
        damaged,
      };
    },

    async getDeck(ref) {
      const scope = requireLocalRef(ref);
      const deck = typeof ref.deckId === "string" ? await options.decks.read(ref.deckId).catch((error: unknown) => {
        if (error instanceof Error && error.message === NOT_FOUND) return null;
        throw error;
      }) : null;
      if (!owns(deck, scope)) throw new DeckRequestError(NOT_FOUND);
      return view(deck);
    },

    async createDeck(ref) {
      const scope = requireLocalRef(ref);
      const parsed = deckCreateInputSchema.safeParse(ref.deck);
      if (!parsed.success) throw new DeckRequestError(zodMessage(parsed.error));
      const { decks } = await options.decks.list();
      if (decks.filter((deck) => owns(deck, scope)).length >= DECKS_PER_TASK_MAX)
        throw new DeckRequestError(`A task can keep at most ${DECKS_PER_TASK_MAX} decks. Delete one first.`);
      const sources: DeckFile["sources"] = [];
      for (const source of parsed.data.sources) {
        const read = await readSource(scope.workspacePath, source.path);
        if (!read) throw new DeckRequestError(`The source "${source.label}" is not a readable file inside this project (${source.path}).`);
        sources.push({ ...source, ...read });
      }
      const at = now();
      const deck: DeckFile = {
        version: 1,
        id: `deck-${randomBytes(8).toString("hex")}`,
        owner: { workspaceKey: scope.workspaceKey, workspacePath: scope.workspacePath, taskId: scope.taskId },
        title: parsed.data.title,
        sources,
        cards: parsed.data.cards,
        progress: { order: parsed.data.cards.map((card) => card.id), position: 0, results: {} },
        createdAt: at,
        updatedAt: at,
      };
      await options.decks.create(deck);
      return view(deck);
    },

    async renameDeck(ref) {
      const title = typeof ref.title === "string" ? ref.title.replace(/[\s\p{Cc}]+/gu, " ").trim() : "";
      if (!title || title.length > DECK_TITLE_MAX_CHARS) throw new DeckRequestError(`A deck title is 1 to ${DECK_TITLE_MAX_CHARS} characters.`);
      return change(ref, (deck) => ({ ...deck, title }));
    },

    async saveDeckCard(ref) {
      const parsed = deckCardInputSchema.safeParse(ref.card);
      if (!parsed.success) throw new DeckRequestError(zodMessage(parsed.error));
      const card = parsed.data;
      return change(ref, (deck) => {
        if (card.source !== undefined && !deck.sources.some((source) => source.id === card.source))
          throw new DeckRequestError("The card cites a source this deck does not have.");
        if (card.quote !== undefined && card.source === undefined) throw new DeckRequestError("A quote needs its source.");
        const exists = deck.cards.some((entry) => entry.id === card.id);
        if (!exists && deck.cards.length >= 200) throw new DeckRequestError("A deck has at most 200 cards.");
        return { ...deck, cards: exists ? deck.cards.map((entry) => (entry.id === card.id ? card : entry)) : [...deck.cards, card] };
      });
    },

    async deleteDeckCard(ref) {
      return change(ref, (deck) => {
        if (!deck.cards.some((card) => card.id === ref.cardId)) throw new DeckRequestError("That card no longer exists.");
        if (deck.cards.length === 1) throw new DeckRequestError("A deck keeps at least one card. Delete the deck instead.");
        return { ...deck, cards: deck.cards.filter((card) => card.id !== ref.cardId) };
      });
    },

    async removeDeckSource(ref) {
      return change(ref, (deck) => {
        if (!deck.sources.some((source) => source.id === ref.sourceId)) throw new DeckRequestError("That source is no longer in the deck.");
        return {
          ...deck,
          sources: deck.sources.filter((source) => source.id !== ref.sourceId),
          cards: deck.cards.map(({ source, quote, ...card }) => (source === ref.sourceId ? card : { ...card, ...(source ? { source } : {}), ...(quote ? { quote } : {}) })),
        };
      });
    },

    async recordDeckPractice(ref) {
      const outcome = deckOutcomeSchema.safeParse(ref.outcome);
      if (!outcome.success || !deckItemIdSchema.safeParse(ref.cardId).success) throw new DeckRequestError("Mark a card known or missed.");
      return change(ref, (deck) => {
        const progress = reconcileDeckProgress(deck);
        if (!progress.order.includes(ref.cardId)) throw new DeckRequestError("That card no longer exists.");
        const current = progress.order[progress.position];
        return {
          ...deck,
          progress: {
            ...progress,
            results: { ...progress.results, [ref.cardId]: outcome.data },
            position: current === ref.cardId ? progress.position + 1 : progress.position,
            practicedAt: now(),
          },
        };
      });
    },

    async shuffleDeck(ref) {
      return change(ref, (deck) => {
        const seed = randomInt(1, 0xffff_ffff);
        return { ...deck, progress: { ...deck.progress, order: shuffledOrder(deck.cards.map((card) => card.id), seed), position: 0, shuffleSeed: seed } };
      });
    },

    async restartDeckPractice(ref) {
      return change(ref, (deck) => ({
        ...deck,
        progress: { ...deck.progress, position: 0, ...(ref.clearResults ? { results: {} } : {}) },
      }));
    },

    async deleteDeck(ref) {
      const scope = requireLocalRef(ref);
      let reminderCancelled = false;
      await options.decks.update(typeof ref.deckId === "string" ? ref.deckId : "", async (current) => {
        if (!owns(current, scope)) throw new DeckRequestError(NOT_FOUND);
        if (current.reminder && options.reminders) {
          // The reminder goes first, so a deleted deck never leaves a reminder pointing at nothing.
          await options.reminders.delete({ ...reminderTarget(current), automationId: current.reminder.automationId }).catch((error: unknown) => {
            if (!/not found|no such/i.test(error instanceof Error ? error.message : String(error))) throw error;
          });
          reminderCancelled = true;
        }
        return null;
      });
      return { deleted: true, reminderCancelled };
    },

    async scheduleDeckReminder(ref) {
      const cron = typeof ref.cron === "string" ? ref.cron.trim() : "";
      if (!cron || cron.length > 120) throw new DeckRequestError("Choose when to be reminded.");
      const reminders = options.reminders;
      if (!reminders) throw new DeckRequestError("Practice reminders need the desktop scheduler.");
      return change(ref, async (deck, scope) => {
        if (deck.reminder) throw new DeckRequestError("This deck already has a reminder. Cancel it first.");
        const created = await reminders.create({
          ...reminderTarget(deck),
          targetTaskId: scope.taskId,
          title: `Practice: ${deck.title}`.slice(0, 120),
          cronExpr: cron,
          prompt: deckReminderPrompt(deck),
        });
        return { ...deck, reminder: { automationId: created.automationId, cron } };
      });
    },

    async setDeckReminderPaused(ref) {
      const reminders = options.reminders;
      if (!reminders) throw new DeckRequestError("Practice reminders need the desktop scheduler.");
      return change(ref, async (deck) => {
        if (!deck.reminder) throw new DeckRequestError("This deck has no reminder.");
        await reminders.setEnabled({ ...reminderTarget(deck), automationId: deck.reminder.automationId, enabled: ref.paused !== true });
        return deck;
      });
    },

    async cancelDeckReminder(ref) {
      const reminders = options.reminders;
      return change(ref, async (deck) => {
        if (!deck.reminder) throw new DeckRequestError("This deck has no reminder.");
        if (reminders)
          await reminders.delete({ ...reminderTarget(deck), automationId: deck.reminder.automationId }).catch((error: unknown) => {
            if (!/not found|no such/i.test(error instanceof Error ? error.message : String(error))) throw error;
          });
        const { reminder: _removed, ...rest } = deck;
        return rest;
      });
    },
  };
}
