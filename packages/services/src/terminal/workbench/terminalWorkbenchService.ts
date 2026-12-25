// The Local Host terminal workbench service (specs/terminal-workbench.md). Every request is
// validated at runtime before it touches a file, a process or a model.
import { join } from "node:path";
import {
  deleteContextualClipRequestSchema,
  deleteTerminalWorkflowRequestSchema,
  listTerminalBookmarksRequestSchema,
  listTerminalWorkflowsRequestSchema,
  parseTerminalWorkbenchRequest as parse,
  readCommandHelpRequestSchema,
  removeTerminalBookmarkRequestSchema,
  saveContextualClipRequestSchema,
  saveTerminalBookmarkRequestSchema,
  saveTerminalWorkflowRequestSchema,
  terminalAssistRequestSchema,
} from "@orvlet/shared/terminal-workbench-protocol";
import { z } from "zod";
import { ContextualClipsService } from "../../clips/contextualClipsService.js";
import type { ITerminalWorkbenchService } from "../terminalWorkbench.js";
import { createTerminalAssist, type TerminalAssistDependencies } from "./terminalAssist.js";
import { createTerminalBookmarkStore } from "./terminalBookmarkStore.js";
import { readCommandHelp } from "./terminalCommandHelp.js";
import { createTerminalWorkflowFiles } from "./terminalWorkflowFiles.js";

export interface TerminalWorkbenchServiceOptions extends TerminalAssistDependencies {
  /** The Orvlet data folder; bookmarks, clips and personal workflows live under it. */
  dataRoot: string;
  /** Environment for `--help` runs (the terminal's PATH). */
  helpEnv(): NodeJS.ProcessEnv;
  onWarning?: (message: string, details?: Record<string, unknown>) => void;
}

const cancelSchema = z.object({ requestId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) });

export function createTerminalWorkbenchService(options: TerminalWorkbenchServiceOptions): ITerminalWorkbenchService {
  const warn = options.onWarning;
  const bookmarks = createTerminalBookmarkStore({
    path: join(options.dataRoot, "terminal-bookmarks.json"),
    ...(warn ? { onWarning: warn } : {}),
  });
  const clips = new ContextualClipsService(join(options.dataRoot, "clips.json"), warn);
  const workflows = createTerminalWorkflowFiles({ personalDir: join(options.dataRoot, "workflows") });
  const assist = createTerminalAssist(options);

  return {
    async listBookmarks(raw) {
      const request = parse(listTerminalBookmarksRequestSchema, raw);
      return { bookmarks: await bookmarks.list(request.workspaceKey) };
    },
    async saveBookmark(raw) {
      const request = parse(saveTerminalBookmarkRequestSchema, raw);
      return { bookmark: await bookmarks.save(request.workspaceKey, request.bookmark) };
    },
    async removeBookmark(raw) {
      const request = parse(removeTerminalBookmarkRequestSchema, raw);
      return { removed: await bookmarks.remove(request.workspaceKey, request.id) };
    },
    async listWorkflows(raw) {
      const request = parse(listTerminalWorkflowsRequestSchema, raw ?? {});
      return await workflows.list(request.workspacePath);
    },
    async saveWorkflow(raw) {
      const request = parse(saveTerminalWorkflowRequestSchema, raw);
      return { workflow: await workflows.save(request) };
    },
    async deleteWorkflow(raw) {
      const request = parse(deleteTerminalWorkflowRequestSchema, raw);
      return { removed: await workflows.remove(request) };
    },
    async listClips() {
      return { clips: await clips.getClips() };
    },
    async saveClip(raw) {
      const request = parse(saveContextualClipRequestSchema, raw);
      const { id, ...input } = request.clip;
      return { clip: await clips.saveClip({ ...input, ...(id ? { id } : {}) }) };
    },
    async deleteClip(raw) {
      const request = parse(deleteContextualClipRequestSchema, raw);
      return { removed: await clips.removeClip(request.id) };
    },
    async readCommandHelp(raw) {
      const request = parse(readCommandHelpRequestSchema, raw);
      return await readCommandHelp({ ...request, env: options.helpEnv() });
    },
    async assist(raw) {
      return await assist.assist(parse(terminalAssistRequestSchema, raw));
    },
    async cancelAssist(raw) {
      assist.cancel(parse(cancelSchema, raw).requestId);
    },
  };
}
