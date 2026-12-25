import { createOpenInEditorRemoteTarget, type EditorInfo, type RemoteTarget } from "@orvlet/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { ChevronDown, FolderOpen } from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { addOpenInEditorListener } from "@/lib/openInEditorRequest.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { persistLastSelectedEditorId, readLastSelectedEditorId } from "@/lib/editorPreference.js";
import {
  resolveWorkspaceEditorSelection,
  shouldPersistWorkspaceEditorSelection,
} from "@/lib/workspaceEditorSelection.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { isFileManagerOpenTarget } from "@/lib/openWithEditors.js";
import { logger } from "@/logger.js";

export function WorkspaceEditorButtonGroup({
  disabledReason,
  workspaceAbsPath,
  workspaceIdentity,
  remoteTarget,
  onSelectedEditorChange,
  className,
  menuTriggerClassName,
}: {
  /** Extra classes for the split button; hosts use it to collapse the group at narrow widths. */
  className?: string;
  /** Extra classes for the secondary "choose app" chevron, which collapses before the main button. */
  menuTriggerClassName?: string;
  disabledReason?: string;
  workspaceAbsPath: string;
  workspaceIdentity?: string;
  remoteTarget?: RemoteTarget;
  onSelectedEditorChange?: (editor: EditorInfo | null) => void;
}) {
  const { intl } = useOrvletIntl();
  const platform = usePlatform();
  const isOfficeMode = useIsOfficeMode();

  const [installedEditors, setInstalledEditors] = useState<EditorInfo[]>([]);
  const [selectedEditorId, setSelectedEditorId] = useState<string | null>(() =>
    readLastSelectedEditorId(),
  );

  useEffect(() => {
    let disposed = false;

    platform
      .getInstalledEditors()
      .then((editors) => {
        if (disposed) {
          return;
        }

        setInstalledEditors(editors);
      })
      .catch((error) => {
        logger.warn("[WorkspaceEditorButtonGroup] Get installed IDE The list failed:", error);
      });

    return () => {
      disposed = true;
    };
  }, [platform]);

  const { availableEditors, selectedEditor } = useMemo(
    () =>
      resolveWorkspaceEditorSelection({
        installedEditors: isOfficeMode
          ? installedEditors.filter(isFileManagerOpenTarget)
          : installedEditors,
        selectedEditorId,
        remoteTarget,
      }),
    [installedEditors, isOfficeMode, remoteTarget, selectedEditorId],
  );

  useEffect(() => {
    onSelectedEditorChange?.(selectedEditor);
  }, [onSelectedEditorChange, selectedEditor]);
  const editorIconClassName = "size-5 shrink-0";
  const editorMenuIconClassName = "size-5 shrink-0";

  const handleOpenEditor = (editor: EditorInfo) => {
    if (disabledReason) {
      return;
    }
    setSelectedEditorId(editor.id);
    if (shouldPersistWorkspaceEditorSelection("explicit")) {
      persistLastSelectedEditorId(editor.id);
    }
    const openOptions =
      remoteTarget || workspaceIdentity
        ? {
            remoteTarget: remoteTarget ? createOpenInEditorRemoteTarget(remoteTarget) : undefined,
            workspaceIdentity,
          }
        : undefined;

    void platform.openInEditor(editor.id, workspaceAbsPath, openOptions).then((result) => {
      if (result.success) {
        return;
      }
      logger.warn("[WorkspaceEditorButtonGroup] Opened Editor Failed", {
        editorId: editor.id,
        workspaceAbsPath,
        workspaceIdentity,
        error: result.error ?? "unknown-error",
      });
    });
  };

  // The command palette's "Open in editor" asks this button to act (specs/clean-pro-ui.md, phase 2c).
  const selectedEditorRef = useRef<EditorInfo | null>(null);
  selectedEditorRef.current = selectedEditor;
  const handleOpenEditorRef = useRef(handleOpenEditor);
  handleOpenEditorRef.current = handleOpenEditor;
  useEffect(
    () =>
      addOpenInEditorListener(() => {
        if (selectedEditorRef.current) handleOpenEditorRef.current(selectedEditorRef.current);
      }),
    [],
  );

  if (!selectedEditor) {
    return null;
  }
  const openInLabel =
    disabledReason ??
    intl.formatMessage({ id: "appHeader.openInEditor" }, { editor: selectedEditor.name });

  return (
    <div
      className={cn(
        // Ghost icon pair (phase 2c): no outlined pill and no visible label; "Open in {editor}" is the tooltip.
        "flex shrink-0 items-center h-7 overflow-hidden rounded-lg p-0 hover:bg-hover",
        className,
      )}
    >
      <ControlHintTooltip title={openInLabel} side="bottom">
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          className="h-7 w-auto gap-1.5 rounded-none border-0 px-2 text-ui-sm font-medium text-foreground-subtle hover:bg-transparent hover:text-foreground"
          disabled={Boolean(disabledReason)}
          onClick={() => handleOpenEditor(selectedEditor)}
          aria-label={intl.formatMessage(
            { id: "appHeader.openInEditor" },
            { editor: selectedEditor.name },
          )}
        >
          {isFileManagerOpenTarget(selectedEditor) ? (
            <FolderOpen className="size-4 shrink-0" aria-hidden="true" />
          ) : (
            <img
              src={selectedEditor.iconDataUrl}
              alt=""
              aria-hidden="true"
              className={`${editorIconClassName} grayscale`}
            />
          )}
          {/* A visible label at every width the button shows: keep the explicit editor name at standard 1280px windows (DESIGN.md:629). */}
          <span className="whitespace-nowrap @max-[919px]/workspace-header:hidden">
            {intl.formatMessage({ id: "appHeader.openInEditor" }, { editor: selectedEditor.name })}
          </span>
          <span className="whitespace-nowrap @min-[920px]/workspace-header:hidden">Open</span>
        </Button>
      </ControlHintTooltip>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            className={cn(
              "rounded-none border-0 text-foreground-subtlest !w-5 hover:bg-transparent",
              menuTriggerClassName,
            )}
            disabled={Boolean(disabledReason)}
            aria-label={intl.formatMessage({ id: "appHeader.selectOpenApp" })}
            title={disabledReason ?? intl.formatMessage({ id: "appHeader.selectOpenApp" })}
          >
            <ChevronDown className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>

        <DropdownMenuContent align="end" className="w-40">
          <DropdownMenuRadioGroup
            value={selectedEditor.id}
            onValueChange={(editorId) => {
              const editor = availableEditors.find((candidate) => candidate.id === editorId);
              if (!editor) {
                return;
              }

              handleOpenEditor(editor);
            }}
          >
            {availableEditors.map((editor) => (
              <DropdownMenuRadioItem key={editor.id} value={editor.id}>
                <img
                  src={editor.iconDataUrl}
                  alt={editor.name}
                  className={editorMenuIconClassName}
                />
                {editor.name}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
