// The file editor's side of language intelligence (specs/file-editor.md, "Language intelligence"):
// the Local Host port for local workspaces, and the app callbacks the CodeMirror features use.
import { useMemo } from "react";
import type { IFileService, ILanguageServerService } from "@orvlet/services";
import { sendSteerTextToTask } from "@/lib/diffCommentSteer.js";
import type { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import type { WorkspaceConnectionAgentService } from "@/v4/workspaceConnectionRegistry.js";
import { getFileEditorDraftKey, isDraftDirty, useFileEditorDraftStore } from "@/lib/fileEditor.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import type { CodeEditorLanguageServer } from "./CodeEditorView.js";
import { formatFixRequest } from "./codemirror/lsp/diagnostics.js";
import type { OtherFilesConfirmation } from "./codemirror/lsp/languageFeatureDeps.js";

type ConfirmDialog = ReturnType<typeof useConfirmDialog>;

export interface EditorLanguageServerInput {
  workspaceRoot: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  isRemote: boolean;
  languageServerService: ILanguageServerService | null | undefined;
  fileService: Pick<IFileService, "readWorkspaceTextFile" | "writeWorkspaceTextFile">;
  agentService: WorkspaceConnectionAgentService | null;
  taskId: string | null;
  confirm: ConfirmDialog;
  onOpenFile?: (path: string, line: number, column?: number) => void;
}

function describeConfirmation(request: OtherFilesConfirmation, workspaceRoot: string): string {
  const relative = (path: string) => (path.startsWith(`${workspaceRoot}/`) ? path.slice(workspaceRoot.length + 1) : path);
  const shown = request.files.slice(0, 12).map(relative).join(", ");
  const more = request.files.length > 12 ? ` and ${request.files.length - 12} more` : "";
  const unsupported = request.unsupported.length > 0 ? ` Not performed: ${request.unsupported.join(", ")}.` : "";
  return `${request.title} also changes ${request.files.length} other ${request.files.length === 1 ? "file" : "files"}: ${shown}${more}. They are written now, each only if it did not change since it was read.${unsupported}`;
}

export function useEditorLanguageServer(input: EditorLanguageServerInput): CodeEditorLanguageServer {
  const {
    workspaceRoot,
    workspaceIdentity,
    remoteSessionId,
    isRemote,
    languageServerService,
    fileService,
    agentService,
    taskId,
    confirm,
    onOpenFile,
  } = input;
  return useMemo<CodeEditorLanguageServer>(() => {
    const port = !isRemote && languageServerService ? languageServerService : null;
    return {
      port,
      ...(isRemote ? { unavailableMessage: "Language servers run only for local projects." } : {}),
      deps: {
        openFile: (path, line, column) => onOpenFile?.(path, line, column),
        async readFile(path) {
          try {
            const result = await fileService.readWorkspaceTextFile({ workspaceRoot, path });
            return result.status === "ok" ? { content: result.content, sha256: result.version.sha256 } : { error: result.status };
          } catch (error) {
            return { error: getErrorMessage(error) };
          }
        },
        async writeFile(path, content, expectedSha256) {
          try {
            const result = await fileService.writeWorkspaceTextFile({ workspaceRoot, path, content, expectedSha256 });
            return result.status === "saved" ? "saved" : result.status === "conflict" ? "conflict" : "failed";
          } catch {
            return "failed";
          }
        },
        hasUnsavedDraft(path) {
          const key = getFileEditorDraftKey({ workspacePath: workspaceRoot, workspaceIdentity, path });
          return isDraftDirty(useFileEditorDraftStore.getState().drafts[key]);
        },
        confirmOtherFiles: (request) =>
          confirm({
            title: request.title,
            description: describeConfirmation(request, workspaceRoot),
            confirmLabel: "Apply",
          }),
        fixWithAgent:
          agentService && taskId
            ? (request) =>
                sendSteerTextToTask({
                  agentService,
                  scope: {
                    workspacePath: workspaceRoot,
                    ...(workspaceIdentity ? { workspaceIdentity } : {}),
                    ...(remoteSessionId ? { remoteSessionId } : {}),
                  },
                  taskId,
                  text: formatFixRequest(request, workspaceRoot),
                  label: "editor-fix",
                })
            : null,
      },
    };
  }, [agentService, confirm, fileService, isRemote, languageServerService, onOpenFile, remoteSessionId, taskId, workspaceIdentity, workspaceRoot]);
}
