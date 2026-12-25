// Browser-safe contract of the Local Host's Second look service (specs/second-look.md). The
// implementation (secondLookService.ts) reads and writes files and must stay out of the browser entry.
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { ModelSelection } from "@orvlet/shared";
import type { ProjectTarget } from "../memory/projectHistoryHost.js";
import type { SecondLookNote } from "./secondLook.js";

export interface SecondLookNoteView extends SecondLookNote {
  taskId: string;
  workspaceKey: string;
  turnId: string;
  createdAt: number;
  usage?: { promptTokens: number; completionTokens: number };
}

/** The second opinion of a finished task (row 2783): disagreements with the goal from a checker the user chose. */
export interface SecondOpinionView {
  id: string;
  taskId: string;
  workspaceKey: string;
  turnId: string;
  createdAt: number;
  disagreements: string[];
  checkerModelId: string;
  checkerFamily: string | null;
  workingFamily: string | null;
  /** False when either family is unknown or both are the same: the opinion is not independent. */
  differentFamily: boolean;
  /** The project's checker pass rate (useful / rated), null before any rating. */
  passRate: number | null;
  rated: number;
  /** A weak checker (under 40% useful after 5 ratings): the UI collapses its opinions. */
  demoted: boolean;
  rating?: "useful" | "false-alarm";
  usage?: { promptTokens: number; completionTokens: number };
}

export interface SecondLookState {
  notes: SecondLookNoteView[];
  opinions?: SecondOpinionView[];
}

export interface ISecondLookService {
  getSetting(params: ProjectTarget): Promise<{ enabled: boolean }>;
  /** Turning it off aborts the project's in-flight review and clears its notes. */
  setSetting(params: ProjectTarget & { enabled: boolean }): Promise<{ enabled: boolean }>;
  /**
   * Second opinion (row 2783), a separate per-project setting, off by default. `checkerModel` is the
   * model the user chose to re-check results; absent means the project's preferred model.
   */
  getOpinionSetting(params: ProjectTarget): Promise<{ enabled: boolean; checkerModel?: ModelSelection | null }>;
  setOpinionSetting(
    params: ProjectTarget & { enabled: boolean; checkerModel?: ModelSelection | null },
  ): Promise<{ enabled: boolean; checkerModel?: ModelSelection | null }>;
  /** Rating an opinion updates the project's checker pass rate. */
  rateOpinion(params: { opinionId: string; rating: "useful" | "false-alarm" }): Promise<void>;
  getState(): Promise<SecondLookState>;
  dismissNote(params: { noteId: string }): Promise<void>;
  readonly onDidChangeState: Event<SecondLookState>;
}

export const ISecondLookService = createServiceDescriptor<ISecondLookService>(ServiceChannels.SecondLook);
