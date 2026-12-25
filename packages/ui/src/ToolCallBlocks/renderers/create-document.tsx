import { officeAppForPath } from "@orvlet/shared/office-apps";
import { trackedRevisionInputSchema, type TrackedRevisionInput } from "@orvlet/shared/docx-tracked-revisions";
import { TrackedRevisionExportButton } from "@/documents/TrackedRevisionExportButton.row1480.js";
import { OfficeAddinSetupButton } from "@/documents/OfficeAddinSetupButtonV153Row761.js";
import { FileTextIcon } from "lucide-react";
import { useCallback, useMemo } from "react";
import { Button } from "@/components/ui/button.js";
import { ToolCallBody } from "@/ToolCallBlocks/ToolCallBody.js";
import { ToolLayout } from "../ToolLayout.js";
import { renderFileChip, type ToolCallBlockRenderContext } from "../shared.js";
import { OpenInOfficeButton } from "@/documents/OpenInOfficeButton.js";

const CREATE_DOCUMENT_ICON = <FileTextIcon className="size-4 shrink-0 text-foreground-subtle" />;
export const CREATE_DOCUMENT_TOOL_NAME = "CreateDocument";

const FORMAT_LABELS: Readonly<Record<string, string>> = {
  docx: "Word document",
  pptx: "PowerPoint presentation",
  xlsx: "Excel workbook",
  pdf: "PDF",
  tex: "LaTeX source",
};

function readPath(value: unknown, key: string): string | null {
  if (typeof value !== "object" || value === null) return null;
  const path = (value as Record<string, unknown>)[key];
  return typeof path === "string" && path.trim() ? path : null;
}

/** Explicit tracked-revision data on the tool input, when it parses (row 1480); never invented. */
export function trackedRevisionsFromInput(input: unknown): TrackedRevisionInput | null {
  if (typeof input !== "object" || input === null) return null;
  const parsed = trackedRevisionInputSchema.safeParse((input as Record<string, unknown>)["trackedRevisions"]);
  return parsed.success ? parsed.data : null;
}

function resultPath(output: unknown): string | null {
  if (typeof output === "string") {
    const match = /document (\/\S+|[A-Za-z]:\\\S+) \(/.exec(output);
    return match?.[1] ?? null;
  }
  return readPath(output, "filePath");
}

export function isCreateDocumentToolCall(toolCall: { toolName?: string; kind?: string }): boolean {
  return toolCall.toolName === CREATE_DOCUMENT_TOOL_NAME;
}

/** CreateDocument row: the file with Preview (specs/document-skills.md). */
export function CreateDocumentToolCallBlock(context: ToolCallBlockRenderContext) {
  const { toolCallNode, isRunning, statusLabel, errorText, onOpenCodeViewer, workspacePath } = context;
  const { toolCall } = toolCallNode;
  const path = useMemo(
    () => resultPath(toolCall.output) ?? readPath(toolCall.input, "file_path"),
    [toolCall.input, toolCall.output],
  );
  const extension = path?.split(".").pop()?.toLowerCase() ?? "";
  const fileName = path?.split(/[\\/]/).pop() ?? "document";
  const absolute = path && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) ? path : path ? `${workspacePath.replace(/[\\/]+$/, "")}/${path}` : null;
  const trackedRevisions = useMemo(() => trackedRevisionsFromInput(toolCall.input), [toolCall.input]);
  const canPreview = toolCall.status === "completed" && Boolean(absolute) && Boolean(onOpenCodeViewer);
  // Office handoff (specs/office-document-bridge.md) only when this task's own workspace is local.
  const localWorkspace = context.workspaceIsLocal === true;
  const openPreview = useCallback(() => {
    if (!absolute || !onOpenCodeViewer) return;
    onOpenCodeViewer({ type: "file", title: fileName, path: absolute });
  }, [absolute, fileName, onOpenCodeViewer]);

  const renderContent = useCallback(
    () => (
      <ToolCallBody
        childToolList={context.childToolList}
        displayModel={context.displayModel}
        toolCall={toolCall}
        workspacePath={workspacePath}
        theme={context.theme}
        codePreviewSettings={context.codePreviewSettings}
        onOpenCodeViewer={onOpenCodeViewer}
        onOpenFileLink={context.onOpenFileLink}
        onOpenBrowserUrl={context.onOpenBrowserUrl}
      />
    ),
    [context, onOpenCodeViewer, toolCall, workspacePath],
  );

  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={CREATE_DOCUMENT_ICON}
        showIcon={context.showIcon !== false}
        canToggle={context.canToggle ?? true}
        forceOpen={context.forceOpen ?? false}
        kindLabel={FORMAT_LABELS[extension] ?? "Document"}
        primaryText={
          path
            ? renderFileChip({
                summary: { path } as never,
                clickable: canPreview,
                onClick: openPreview,
                basePath: workspacePath,
              })
            : "Create document"
        }
        secondaryText={toolCall.status === "failed" ? undefined : statusLabel}
        statusLabel={toolCall.status === "failed" ? statusLabel : undefined}
        statusTooltip={toolCall.status === "failed" ? errorText : undefined}
        showFailureStatus={toolCall.status === "failed"}
        isRunning={isRunning}
        title={path ?? "Create document"}
        renderContent={renderContent}
      />
      {canPreview ? (
        <div className="pb-1 pl-6">
          <Button size="xs" variant="ghost" data-testid="preview-created-document" onClick={openPreview}>
            <FileTextIcon className="size-3.5" />
            Preview {fileName}
          </Button>
          <OpenInOfficeButton path={absolute} localWorkspace={localWorkspace} />
          {trackedRevisions ? <TrackedRevisionExportButton input={trackedRevisions} fileName={fileName} /> : null}
          {absolute && officeAppForPath(absolute) ? <OfficeAddinSetupButton localWorkspace={localWorkspace} /> : null}
        </div>
      ) : null}
    </>
  );
}
