import { useId, type ReactNode, type Ref } from "react";
import {
  Code2,
  FileCode2,
  FolderOpen,
  MessageSquare,
  Search,
} from "lucide-react";
import { Button } from "../components/ui/button.js";
import { WindowBar } from "./WindowBar.js";
import { cn } from "../components/lib/utils.js";

export interface WorkspaceWorkbenchToolbarProps {
  mode: "chat" | "code";
  chatVisible?: boolean;
  /** Optional project name kept visible beside the Chat | Code switch in Code-only mode. */
  projectLabel?: string;
  /** Optional active task title kept beside the project name in Code-only mode so switching modes never drops context. */
  taskTitle?: string;
  /** Why Code cannot be opened (for example a disconnected project); Chat stays available. */
  disabledReason?: string;
  onChat: () => void;
  onCode: () => void;
  layoutControlsRef?: Ref<HTMLDivElement>;
  actions?: ReactNode;
  className?: string;
}

/**
 * The Chat | Code mode switch. One active-state encoding: the selected option is a raised surface (no underline,
 * no brand fill), like `SegmentedControl`. Buttons keep `aria-pressed` and their labels.
 */
export function WorkbenchModeSwitch({
  mode,
  disabledReason,
  onChat,
  onCode,
}: {
  mode: "chat" | "code";
  disabledReason?: string;
  onChat: () => void;
  onCode: () => void;
}) {
  const descriptionId = useId();
  const options = [
    { id: "chat", label: "Chat", icon: MessageSquare, onClick: onChat, disabled: false },
    { id: "code", label: "Code", icon: Code2, onClick: onCode, disabled: Boolean(disabledReason) },
  ] as const;
  return (
    <div
      role="group"
      aria-label="Workspace view"
      data-slot="workbench-mode-switch"
      className="flex h-7 shrink-0 items-center gap-0.5 rounded-lg border border-control-border bg-sidebar p-0.5 dark:bg-input [app-region:no-drag]"
    >
      {options.map(({ id, label, icon: Icon, onClick, disabled }) => {
        const pressed = mode === id;
        return (
          <span key={id} className="shrink-0" title={disabled ? disabledReason : undefined}>
            <Button
              type="button"
              variant="ghost"
              size="default"
              onClick={onClick}
              disabled={disabled}
              aria-pressed={pressed}
              aria-describedby={disabled ? descriptionId : undefined}
              className={cn(
                "h-6 gap-1.5 rounded-md border px-2.5 text-ui-sm",
                pressed
                  ? "border-input-border bg-card font-medium text-foreground shadow-xs hover:bg-card dark:border-input-border-hover dark:bg-card-selected dark:[box-shadow:none] dark:hover:bg-card-selected"
                  : "border-transparent font-normal text-foreground-subtle hover:text-foreground",
              )}
            >
              <Icon className="size-3.5" aria-hidden="true" />
              <span>{label}</span>
            </Button>
          </span>
        );
      })}
      {disabledReason ? (
        <span id={descriptionId} className="sr-only">
          {disabledReason}
        </span>
      ) : null}
    </div>
  );
}

/**
 * Presentation only: the shell owns view state and all existing pane actions. In Code-only mode (the chat column is
 * hidden) this row is the window bar and keeps the workspace actions; otherwise the switch lives in the task
 * header's bar so the task view has a single header row (DESIGN.md "Shell and pages").
 */
export function WorkspaceWorkbenchToolbar(props: WorkspaceWorkbenchToolbarProps) {
  return (
    <WindowBar
      testId="workspace-workbench-toolbar"
      ariaLabel="Project workspace"
      containerClassName="@container/workspace-header"
      className={cn("@container/workbench-toolbar min-w-0", props.className)}
      leading={
        <>
          <WorkbenchModeSwitch
            mode={props.mode}
            disabledReason={props.disabledReason}
            onChat={props.onChat}
            onCode={props.onCode}
          />
          {props.mode === "chat" || props.chatVisible ? (
            <div
              ref={props.layoutControlsRef}
              data-workspace-layout-controls="true"
              className="flex shrink-0 items-center border-l border-border pl-2 empty:hidden"
            />
          ) : null}
        </>
      }
      showLeadingDivider={Boolean(props.projectLabel)}
      title={
        props.projectLabel ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            {props.mode === "code" && !props.chatVisible && !props.taskTitle ? (
              <h1
                className="min-w-0 truncate text-ui-base font-medium text-foreground"
                title={props.projectLabel}
              >
                {props.projectLabel}
              </h1>
            ) : (
              <span
                className={cn(
                  "min-w-0 truncate text-ui-base",
                  props.taskTitle ? "min-w-24 max-w-72 shrink font-normal text-foreground-subtle" : "font-medium text-foreground",
                )}
                title={props.projectLabel}
              >
                {props.projectLabel}
              </span>
            )}
            {props.taskTitle ? (
              <>
                <span aria-hidden="true" className="shrink-0 text-foreground-subtlest">/</span>
                {props.mode === "code" && !props.chatVisible ? (
                  <h1
                    className="min-w-0 shrink truncate text-ui-base font-medium text-foreground"
                    title={props.taskTitle}
                  >
                    {props.taskTitle}
                  </h1>
                ) : (
                  <span
                    className="min-w-0 shrink truncate text-ui-base font-medium text-foreground"
                    title={props.taskTitle}
                  >
                    {props.taskTitle}
                  </span>
                )}
              </>
            ) : null}
          </div>
        ) : undefined
      }
      actions={props.actions}
    />
  );
}

export function WorkspaceEditorWelcome({
  projectName,
  onFiles,
  onSearch,
  disabledReason,
}: {
  projectName: string;
  onFiles: () => void;
  onSearch: () => void;
  disabledReason?: string;
}) {
  const descriptionId = useId();
  return (
    <div
      className="flex h-full min-h-0 flex-1 items-start justify-start overflow-auto px-8 pt-10 pb-8 [app-region:no-drag]"
      data-testid="workspace-editor-welcome"
    >
      <div className="flex w-full max-w-md flex-col items-start gap-4 text-left">
        <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-surface text-foreground-subtle">
          <FileCode2 className="size-5" aria-hidden="true" />
        </div>
        <div className="w-full space-y-1">
          <h2 className="truncate text-ui-lg font-medium text-foreground">
            No file open
          </h2>
          <p className="max-w-[70ch] text-ui-sm leading-relaxed text-foreground-subtle">
            {projectName
              ? `Open a file in ${projectName} to start editing, or search across the project.`
              : "Open a file to start editing, or search across the project."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2" title={disabledReason}>
          <Button
            type="button"
            variant="default"
            size="lg"
            className="gap-1.5"
            onClick={onFiles}
            disabled={Boolean(disabledReason)}
            aria-describedby={disabledReason ? descriptionId : undefined}
          >
            <FolderOpen className="size-3.5" aria-hidden="true" />
            Open a file
          </Button>
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="gap-1.5"
            onClick={onSearch}
            disabled={Boolean(disabledReason)}
            aria-describedby={disabledReason ? descriptionId : undefined}
          >
            <Search className="size-3.5" aria-hidden="true" />
            Search project
          </Button>
        </div>
        {disabledReason ? (
          <p id={descriptionId} className="text-ui-sm text-foreground-subtle">
            {disabledReason}
          </p>
        ) : null}
      </div>
    </div>
  );
}
