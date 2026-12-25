// Pinned-context expansion for SessionPane (extracted from SessionPane.tsx,
// row 3494). The handler only resolves the workspace's pins against the
// current files, diagnostics and test run; no pane state is written.
import { useCallback } from "react";
import type { IFileService } from "@orvlet/services";
import type { TestExplorerSnapshot } from "@orvlet/shared/debug-workbench";
import { appendPinnedContext, type ContextPin } from "@/composer-pins/contextPins.js";
import { resolvePinnedContext } from "@/composer-pins/resolvePinnedContext.js";
import { resolveSymbolInWorker } from "@/composer-pins/resolveSymbolWorker.js";
import { treeSitterLanguageForFileName } from "@/file-editor/codemirror/treeSitterLanguages.js";
import { getFileEditorDraftKey, isDraftDirty, useFileEditorDraftStore } from "@/lib/fileEditor.js";
import { logger } from "@/logger.js";

export interface SessionPaneExpandPinnedContextInput {
  workspacePath: string;
  workspaceIdentity?: string;
  contextPins: readonly ContextPin[];
  fileService: IFileService;
  testSnapshot: TestExplorerSnapshot | null;
}

export function useSessionPaneExpandPinnedContext({
  workspacePath,
  workspaceIdentity,
  contextPins,
  fileService,
  testSnapshot,
}: SessionPaneExpandPinnedContextInput) {
  const expandPinnedContext = useCallback(
    async (text: string): Promise<string> => {
      if (contextPins.length === 0) return text;
      const readFile = async (filePath: string): Promise<string | null> => {
        const draftKey = getFileEditorDraftKey({ workspacePath, workspaceIdentity, path: filePath });
        const draft = useFileEditorDraftStore.getState().drafts[draftKey];
        if (draft && isDraftDirty(draft)) return draft.text;
        try {
          const result = await fileService.readWorkspaceTextFile({ workspaceRoot: workspacePath, path: filePath });
          return result.status === "ok" ? result.content : null;
        } catch {
          return null;
        }
      };
      const resolved = await resolvePinnedContext(workspacePath, contextPins, {
        readFile,
        async resolveSymbol({ path, name, nearLine }) {
          const languageId = treeSitterLanguageForFileName(path);
          const source = await readFile(path);
          if (!languageId || source === null) return null;
          return resolveSymbolInWorker({ languageId, text: source, name, row: nearLine - 1 });
        },
        latestTestOutput: (command) =>
          testSnapshot?.run && testSnapshot.run.command === command ? { output: testSnapshot.run.output } : null,
      });
      if (resolved.warnings.length > 0) {
        logger.warn(`[context-pins] ${resolved.warnings.join("; ")}`);
      }
      const withBody = appendPinnedContext(text, resolved.body);
      return resolved.diagnosticsMentions.length > 0
        ? `${withBody}\n\n${resolved.diagnosticsMentions.join(" ")}`
        : withBody;
    },
    [contextPins, fileService, testSnapshot?.run, workspaceIdentity, workspacePath],
  );
  return { expandPinnedContext };
}
