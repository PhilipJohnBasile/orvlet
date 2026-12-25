// The user's dot (specs/dots.md): settings, proactive research and its activity. Local Host only.
import type { Event } from "@orvlet/rpc";
import {
  ServiceChannels,
  type DotActivityEntry,
  type DotEdition,
  type DotFollowUp,
  type DotFollowUpRequest,
  type DotProfileUpdate,
  type DotResearchUpdate,
  type DotView,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface IDotService {
  getDot(): Promise<DotView>;
  /** Saves the name, standards and voice, goals and on/off. Turning the bot off holds research. */
  saveProfile(update: DotProfileUpdate): Promise<DotView>;
  /** Turns proactive research on or off and sets its interval and web access. */
  setResearch(update: DotResearchUpdate): Promise<DotView>;
  /** Pause holds research (the automation is disabled and research sessions are refused). */
  setPaused(params: { paused: boolean }): Promise<DotView>;
  /** Keeps feedback as a preference the bot follows from now on. */
  addFeedback(params: { text: string }): Promise<DotView>;
  removePreference(params: { id: string }): Promise<DotView>;
  /** The research runs, newest first. */
  listActivity(): Promise<DotActivityEntry[]>;
  /** Starts a research run now (the Automations Run now path). */
  runResearchNow(): Promise<{ status: "queued" | "duplicate" }>;
  /** The newest finished research runs as editions of at most five cards (specs/dots.md). */
  listEditions(): Promise<DotEdition[]>;
  /** Follow-ups scheduled in research chats, newest first, with their own answers. */
  listFollowUps(): Promise<DotFollowUp[]>;
  /** Schedules one read-only follow-up in a research run's own task; the user asked for it. */
  scheduleFollowUp(request: DotFollowUpRequest): Promise<DotFollowUp>;
  /** Cancels a follow-up that has not run yet. */
  cancelFollowUp(params: { automationId: string }): Promise<void>;
  /** Stops the current turn of a research run's task. */
  stopRun(params: { taskId: string }): Promise<void>;
  readonly onDidChangeDot: Event<DotView>;
}

export const IDotService = createServiceDescriptor<IDotService>(ServiceChannels.Dots);
