// Guided study, flashcard decks and learning plans (specs/guided-study.md). Local Host only.
import { ServiceChannels } from "@orvlet/shared";
import type { LearnerProfile, LearnerProfileInput } from "@orvlet/shared/learning";
import type { DeckCardInput, DeckCreateInput, DeckOutcome, DeckSummary, DeckView } from "@orvlet/shared/learning-decks";
import type { PlanItemInput, PlanSuggestion, PlanSummary, PlanView } from "@orvlet/shared/learning-plans";
import { createServiceDescriptor } from "../descriptors.js";
import type { MapTilePackDescription, MapTileResult, MapTileSource } from "./mapTiles.js";

export type { MapTilePackDescription, MapTileResult, MapTileSource, MapTileType } from "./mapTiles.js";

export interface LearnerProfileView {
  /** Null until the learner calibrates; the Study style then asks about level and goal. */
  profile: LearnerProfile | null;
  /** The private file on the Local Host that holds it. */
  path: string;
}

export interface LearnerProfileChange extends LearnerProfileView {
  /** Open Study tasks that received the new calibration for their next turn. */
  appliedToOpenTasks: number;
}

/** The task that owns a deck; another task (or project) never sees it. Local projects only. */
export interface LearningTaskRef {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}

export type DeckRef = LearningTaskRef & { deckId: string };

/** A learning plan belongs to a local project. `today` is the client's local date (YYYY-MM-DD) for the review. */
export interface LearningProjectRef {
  workspacePath: string;
  workspaceIdentity?: string;
  today?: string;
}

export type PlanRef = LearningProjectRef & { planId: string };

export interface PlanExportPreview {
  fileName: string;
  /** The .ics text; nothing is written until the user saves it. */
  text: string;
  /** The plan state the text was made from; recordPlanExport refuses a newer plan. */
  basedOn: number;
  events: Array<{ id: string; title: string; due: string; cancelled: boolean }>;
  held: Array<{ id: string; title: string; reason: string }>;
}

export interface ILearningService {
  getLearnerProfile(): Promise<LearnerProfileView>;
  saveLearnerProfile(input: LearnerProfileInput): Promise<LearnerProfileChange>;
  /** A learner correction ("I already know derivatives"); it shapes later hints and practice. */
  addLearnerCorrection(params: { text: string }): Promise<LearnerProfileChange>;
  /**
   * Stores the learner's latest message in the task (the accepted latest utterance, typed or
   * dictated) as a correction tied to that message. Earlier messages are never used.
   */
  rememberLatestUtterance(ref: LearningTaskRef): Promise<LearnerProfileChange>;
  removeLearnerCorrection(params: { id: string }): Promise<LearnerProfileChange>;
  /** Deletes the calibration file; Study tasks go back to asking about level and goal. */
  resetLearnerProfile(): Promise<LearnerProfileChange>;

  // Saved flashcard decks (specs/guided-study.md, "Flashcard decks").
  listDecks(ref: LearningTaskRef): Promise<{ decks: DeckSummary[]; damaged: number }>;
  getDeck(ref: DeckRef): Promise<DeckView>;
  /** Saves a flashcards card as a deck; each listed source must be a readable file in the project. */
  createDeck(ref: LearningTaskRef & { deck: DeckCreateInput }): Promise<DeckView>;
  renameDeck(ref: DeckRef & { title: string }): Promise<DeckView>;
  /** Edits a card, or adds it when the id is new. */
  saveDeckCard(ref: DeckRef & { card: DeckCardInput }): Promise<DeckView>;
  deleteDeckCard(ref: DeckRef & { cardId: string }): Promise<DeckView>;
  /** Removes a source and every quote taken from it; the cards stay without a citation. */
  removeDeckSource(ref: DeckRef & { sourceId: string }): Promise<DeckView>;
  /** Marks a card known or missed; marking the current card moves practice to the next one. */
  recordDeckPractice(ref: DeckRef & { cardId: string; outcome: DeckOutcome }): Promise<DeckView>;
  /** A new random order from the first card; known/missed marks are kept. */
  shuffleDeck(ref: DeckRef): Promise<DeckView>;
  /** Back to the first card; `clearResults` also forgets known/missed marks. */
  restartDeckPractice(ref: DeckRef & { clearResults?: boolean }): Promise<DeckView>;
  /** Deletes the deck and cancels its practice reminder. */
  deleteDeck(ref: DeckRef): Promise<{ deleted: true; reminderCancelled: boolean }>;
  /** A practice reminder in the existing scheduler, bound to the deck's own task. */
  scheduleDeckReminder(ref: DeckRef & { cron: string }): Promise<DeckView>;
  setDeckReminderPaused(ref: DeckRef & { paused: boolean }): Promise<DeckView>;
  cancelDeckReminder(ref: DeckRef): Promise<DeckView>;

  // Learning and application plans (specs/guided-study.md, "Learning plans").
  listPlans(ref: LearningProjectRef): Promise<{ plans: PlanSummary[]; damaged: number }>;
  getPlan(ref: PlanRef): Promise<PlanView>;
  createPlan(ref: LearningProjectRef & { title: string }): Promise<PlanView>;
  renamePlan(ref: PlanRef & { title: string }): Promise<PlanView>;
  deletePlan(ref: PlanRef): Promise<{ deleted: true }>;
  savePlanGoal(ref: PlanRef & { goal: { id: string; text: string; done: boolean } }): Promise<PlanView>;
  removePlanGoal(ref: PlanRef & { goalId: string }): Promise<PlanView>;
  savePlanTarget(ref: PlanRef & { target: { id: string; name: string } }): Promise<PlanView>;
  removePlanTarget(ref: PlanRef & { targetId: string }): Promise<PlanView>;
  /** Adds an item, or corrects one with its change recorded in the item's history. */
  savePlanItem(ref: PlanRef & { item: PlanItemInput }): Promise<PlanView>;
  setPlanItemStatus(ref: PlanRef & { itemId: string; status: "open" | "done" | "cancelled" }): Promise<PlanView>;
  /** Accepts a suggested item into the plan, or rejects (removes) it. */
  reviewPlanItem(ref: PlanRef & { itemId: string; accept: boolean }): Promise<PlanView>;
  /** Adds an answer's suggested plan; every item waits for review. */
  addPlanSuggestion(ref: PlanRef & { suggestion: PlanSuggestion }): Promise<PlanView>;
  /** The calendar file for the plan as it is now; it changes nothing. */
  preparePlanExport(ref: PlanRef): Promise<PlanExportPreview>;
  /** Records what a saved export contained, after the user saved the file. */
  recordPlanExport(ref: PlanRef & { basedOn: number; itemIds: string[] }): Promise<PlanView>;

  // Images for answer cards (specs/linked-places.md, "Images").
  /** A PNG, JPEG, WebP or GIF file inside a local project (at most 2 MiB) as a data URL. */
  readProjectImage(params: { workspacePath: string; workspaceIdentity?: string; path: string }): Promise<{ dataUrl: string }>;

  // Optional basemap tiles for places cards (specs/places-basemap.md, "Tile reader"). Read-only.
  /** The tile type, zoom range, bounds and attribution of a user-chosen MBTiles or PMTiles pack. */
  describeMapTilePack(params: { path: string }): Promise<MapTilePackDescription>;
  /** One tile from a pack, or from a tile URL the user consented to; data is base64 or null. */
  readMapTile(params: { source: MapTileSource; z: number; x: number; y: number }): Promise<MapTileResult>;
}

export const ILearningService = createServiceDescriptor<ILearningService>(ServiceChannels.Learning);
