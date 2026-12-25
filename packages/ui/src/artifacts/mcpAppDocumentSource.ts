/**
 * The workspace file behind an MCP App's document binding (specs/mcp-apps.md, "Document
 * co-editing from a side panel", row 1621): reads and the approved write use the file editor's
 * own hash-guarded read/save, so a file changed since the app read it conflicts instead of
 * being overwritten. Shared undo/redo and export go through the same owner's history and
 * guarded copy when the workspace's Host provides them.
 */
import { useMemo } from "react";
import type { IFileService } from "@orvlet/services";
import type { UndoWorkspaceTextFileResult } from "@orvlet/shared";
import { parseMcpAppDocumentBinding } from "./mcpAppDocumentCoedit.js";
import type { McpAppDocumentStepOutcome } from "./mcpAppNegotiatedHandlers.js";
import type { McpAppDocumentSource } from "./mcpAppNegotiatedPorts.js";

type DocumentFileService = Pick<
  IFileService,
  "readWorkspaceTextFile" | "writeWorkspaceTextFile" | "undoWorkspaceTextFile" | "redoWorkspaceTextFile" | "exportWorkspaceTextFile"
>;

function stepOutcome(result: UndoWorkspaceTextFileResult): McpAppDocumentStepOutcome {
  return result.status === "saved"
    ? { status: "applied" as const, revision: result.version.sha256 }
    : result.status === "conflict"
      ? { status: "changed" as const }
      : result.status === "nothing"
        ? { status: "nothing" as const }
        : { status: "failed" as const };
}

/** The co-editing document an opening tool result declares, or undefined when it binds none. */
export function mcpAppDocumentSourceForToolResult(input: {
  fileService: DocumentFileService;
  workspaceRoot: string;
  structuredContentJson?: string;
}): McpAppDocumentSource | undefined {
  const relativePath = parseMcpAppDocumentBinding(input.structuredContentJson);
  if (!relativePath) return undefined;
  const { fileService, workspaceRoot } = input;
  // The editor read/write takes the contained absolute path; the binding itself stays relative.
  const root = workspaceRoot.replace(/\/+$/u, "");
  const path = `${root}/${relativePath}`;
  const canStep = Boolean(fileService.undoWorkspaceTextFile && fileService.redoWorkspaceTextFile);
  const canExport = Boolean(fileService.exportWorkspaceTextFile);
  return {
    relativePath,
    read: async () => {
      const result = await fileService.readWorkspaceTextFile({ workspaceRoot, path });
      return result.status === "ok"
        ? { revision: result.version.sha256, text: result.content }
        : { error: result.message };
    },
    write: async (baseRevision, newText) => {
      const result = await fileService.writeWorkspaceTextFile({
        workspaceRoot,
        path,
        content: newText,
        expectedSha256: baseRevision,
      });
      return result.status === "saved"
        ? { status: "applied" as const, revision: result.version.sha256 }
        : result.status === "conflict"
          ? { status: "changed" as const }
          : { status: "failed" as const };
    },
    ...(canStep
      ? {
          undo: async (baseRevision: string) =>
            stepOutcome(await fileService.undoWorkspaceTextFile!({ workspaceRoot, path, expectedSha256: baseRevision })),
          redo: async (baseRevision: string) =>
            stepOutcome(await fileService.redoWorkspaceTextFile!({ workspaceRoot, path, expectedSha256: baseRevision })),
        }
      : {}),
    ...(canExport
      ? {
          targetState: async (targetRelativePath: string) => {
            const result = await fileService.readWorkspaceTextFile({
              workspaceRoot,
              path: `${root}/${targetRelativePath}`,
            });
            return result.status === "ok"
              ? { exists: true as const, revision: result.version.sha256 }
              : result.status === "missing"
                ? { exists: false as const }
                : { error: result.message };
          },
          exportCopy: async (baseRevision: string, targetRelativePath: string, expectedTargetRevision: string | null) => {
            const result = await fileService.exportWorkspaceTextFile!({
              workspaceRoot,
              path,
              targetPath: `${root}/${targetRelativePath}`,
              expectedSha256: baseRevision,
              expectedTargetSha256: expectedTargetRevision,
            });
            return result.status === "exported"
              ? { status: "exported" as const, revision: result.version.sha256 }
              : result.status === "conflict"
                ? { status: (result.conflictOn === "source" ? "changed-source" : "changed-target") as "changed-source" | "changed-target" }
                : { status: "failed" as const };
          },
        }
      : {}),
  };
}

/** The bound document of one task app tab; remote workspaces bind none in this slice. */
export function useMcpAppDocumentSource(input: {
  fileService: DocumentFileService;
  workspaceRoot: string;
  remote: boolean;
  structuredContentJson?: string;
}): McpAppDocumentSource | undefined {
  const { fileService, workspaceRoot, remote, structuredContentJson } = input;
  return useMemo(
    () =>
      remote
        ? undefined
        : mcpAppDocumentSourceForToolResult({ fileService, workspaceRoot, structuredContentJson }),
    [fileService, remote, structuredContentJson, workspaceRoot],
  );
}
