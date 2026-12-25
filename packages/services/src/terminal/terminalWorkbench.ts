// The Local Host terminal workbench (specs/terminal-workbench.md, "Services and ownership"):
// bookmarks with notes, workflows, clips, `--help` reading and terminal assist.
import { ServiceChannels, type ContextualClip } from "@orvlet/shared";
import type {
  ReadCommandHelpResult,
  TerminalAssistRequest,
  TerminalAssistResult,
  TerminalBookmark,
  TerminalWorkflowFile,
  TerminalWorkflowSource,
} from "@orvlet/shared/terminal-workbench-protocol";
import { createServiceDescriptor } from "../descriptors.js";

export type TerminalBookmarkInput = Omit<TerminalBookmark, "createdAt" | "updatedAt">;

export interface ContextualClipSaveInput {
  id?: string;
  title: string;
  content: string;
  scope: ContextualClip["scope"];
  language?: string;
  trigger?: string;
}

export interface ITerminalWorkbenchService {
  /** Saved bookmarks of one project (`workspaceIdentity?.trim() || workspacePath`), newest first. */
  listBookmarks(request: { workspaceKey: string }): Promise<{ bookmarks: TerminalBookmark[] }>;
  /** Creates or replaces a bookmark (by id). */
  saveBookmark(request: { workspaceKey: string; bookmark: TerminalBookmarkInput }): Promise<{ bookmark: TerminalBookmark }>;
  removeBookmark(request: { workspaceKey: string; id: string }): Promise<{ removed: boolean }>;
  /** Personal workflows, and project workflows when `workspacePath` is given. */
  listWorkflows(request: { workspacePath?: string }): Promise<{ workflows: TerminalWorkflowFile[]; warnings: string[] }>;
  saveWorkflow(request: {
    source: TerminalWorkflowSource;
    workspacePath?: string;
    name: string;
    markdown: string;
  }): Promise<{ workflow: TerminalWorkflowFile }>;
  deleteWorkflow(request: { source: TerminalWorkflowSource; workspacePath?: string; name: string }): Promise<{ removed: boolean }>;
  /** The user's clips, or the defaults while none are saved (`custom` false). */
  listClips(): Promise<{ clips: ContextualClip[] }>;
  saveClip(request: { clip: ContextualClipSaveInput }): Promise<{ clip: ContextualClip }>;
  deleteClip(request: { id: string }): Promise<{ removed: boolean }>;
  /** Runs `<program> [subcommands] --help` without a shell in the project folder. */
  readCommandHelp(request: { workspacePath: string; program: string; subcommands?: string[] }): Promise<ReadCommandHelpResult>;
  /** One request to the current model: a fix, next commands, or a command from a description. */
  assist(request: TerminalAssistRequest): Promise<TerminalAssistResult>;
  /** Cancels an assist request that is still running; unknown ids are ignored. */
  cancelAssist(request: { requestId: string }): Promise<void>;
}

export const ITerminalWorkbenchService = createServiceDescriptor<ITerminalWorkbenchService>(ServiceChannels.TerminalWorkbench);
