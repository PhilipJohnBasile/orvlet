// One row of the Background tasks pane (specs/background-tasks.md): a disclosure with the task's
// status and elapsed time; expanded it shows the output tail and the actions that apply.
import { memo, useMemo, useRef, useEffect, type ReactNode } from "react";
import {
  BotIcon,
  ChevronRightIcon,
  GitPullRequestIcon,
  GlobeIcon,
  LoaderCircleIcon,
  ServerIcon,
  SquareTerminalIcon,
  Workflow as WorkflowIcon,
  EyeIcon,
} from "lucide-react";
import type { IEnvironmentService } from "@orvlet/services";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useBackgroundBashOutput } from "@/hooks/useBackgroundBashOutput.js";
import { useEnvironmentRunOutput } from "@/environments/useProjectEnvironment.js";
import { WorkflowBreakdown } from "@/app-shell/BackgroundTaskWorkflowBreakdown.js";
import {
  backgroundTaskElapsedMs,
  formatBackgroundTaskElapsed,
  formatBackgroundTaskTokens,
  tailOutputLines,
  type BackgroundTaskItem,
} from "@/app-shell/backgroundTasksModel.js";

const OUTPUT_TAIL_LINES = 40;
// Same escape-sequence pattern as the environment panel's output view.
const ANSI_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");

export interface BackgroundTaskRowActions {
  onOpenOutput?: (item: BackgroundTaskItem) => void;
  onStop?: (item: BackgroundTaskItem) => void;
  /** Starts the same action or dev server again (environment runs). */
  onRestart?: (item: BackgroundTaskItem) => void;
  /** Hides a finished row from this view; nothing is deleted. */
  onRemove?: (item: BackgroundTaskItem) => void;
  onCopyCommand?: (item: BackgroundTaskItem) => void;
  onOpenInBrowser?: (item: BackgroundTaskItem) => void;
  onOpenInTerminal?: (item: BackgroundTaskItem) => void;
  /** An idle agent session's transcript summarised on this Mac (row 2776). */
  onSummarizeLocally?: (item: BackgroundTaskItem) => void;
}

export interface BackgroundTaskLocalSummary {
  text?: string;
  messages?: number;
  busy?: boolean;
  error?: string;
}

export interface BackgroundTaskOutputTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string;
}

function KindIcon({ item }: { item: BackgroundTaskItem }) {
  const className = "size-4 shrink-0 text-foreground-subtle";
  switch (item.kind) {
    case "command":
      return <SquareTerminalIcon aria-hidden className={className} />;
    case "monitor":
      return <EyeIcon aria-hidden className={className} />;
    case "agent":
      return <BotIcon aria-hidden className={className} />;
    case "workflow":
      return <WorkflowIcon aria-hidden className={className} />;
    case "environment":
      return item.environment?.runKind === "server" ? (
        <ServerIcon aria-hidden className={className} />
      ) : (
        <SquareTerminalIcon aria-hidden className={className} />
      );
    case "pull-request":
      return <GitPullRequestIcon aria-hidden className={className} />;
  }
}

function statusTone(status: string): string {
  if (status === "failed" || status === "timed_out" || status === "spawn_error") return "text-destructive";
  if (status === "running" || status === "watching") return "text-foreground-subtle";
  if (status === "paused") return "text-warning";
  return "text-foreground-subtlest";
}

function CommandOutput({
  item,
  target,
  expanded,
  visible,
  onFinalStatus,
}: {
  item: BackgroundTaskItem;
  target: BackgroundTaskOutputTarget;
  expanded: boolean;
  visible: boolean;
  onFinalStatus: (status: string | null) => void;
}) {
  const { intl } = useOrvletIntl();
  const preview = useBackgroundBashOutput(
    { ...target, workId: item.workId ?? "" },
    // Poll while expanded; a finished command is read once so its final status is known.
    visible && Boolean(item.workId) && (expanded || item.status === "ended"),
  );
  const finalStatus = preview.latest && preview.latest.status !== "running" ? preview.latest.status : null;
  useEffect(() => onFinalStatus(finalStatus), [finalStatus, onFinalStatus]);
  if (!expanded) return null;
  if (preview.error) {
    return (
      <div role="alert" className="flex items-center gap-2 text-ui-sm text-destructive">
        <span>{intl.formatMessage({ id: `bashOutput.error.${preview.error}` })}</span>
        <Button variant="ghost" size="xs" onClick={preview.refresh}>
          {intl.formatMessage({ id: "backgroundTasks.retry" })}
        </Button>
      </div>
    );
  }
  const text = preview.display?.output ?? "";
  return (
    <OutputTail
      text={text}
      loading={!preview.display}
      truncated={Boolean(preview.display?.truncated)}
    />
  );
}

function EnvironmentOutput({ service, runId }: { service: IEnvironmentService | null; runId: string }) {
  const output = useEnvironmentRunOutput(service, runId);
  return <OutputTail text={output.text.replace(ANSI_PATTERN, "")} loading={false} truncated={output.truncated} />;
}

function OutputTail({ text, loading, truncated }: { text: string; loading: boolean; truncated: boolean }) {
  const { intl } = useOrvletIntl();
  const ref = useRef<HTMLPreElement>(null);
  const tail = useMemo(() => tailOutputLines(text, OUTPUT_TAIL_LINES), [text]);
  const clipped = truncated || tail.length < text.replace(/\s+$/, "").length;
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [tail]);
  if (loading) {
    return <LoaderCircleIcon aria-hidden className="size-3.5 animate-spin text-foreground-subtlest" />;
  }
  return (
    <div className="flex flex-col gap-1">
      {clipped && tail ? (
        <span className="text-ui-xs text-foreground-subtlest">
          {intl.formatMessage({ id: "backgroundTasks.outputTruncated" })}
        </span>
      ) : null}
      <pre
        ref={ref}
        tabIndex={0}
        data-testid="background-task-output"
        className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface px-2 py-1.5 font-mono text-ui-sm leading-5 text-foreground"
      >
        {tail || intl.formatMessage({ id: "backgroundTasks.noOutput" })}
      </pre>
    </div>
  );
}

function ActionButton({ onClick, children, disabled, testId }: { onClick: () => void; children: ReactNode; disabled?: boolean; testId: string }) {
  return (
    <Button type="button" variant="ghost" size="xs" disabled={disabled} data-testid={testId} onClick={onClick}>
      {children}
    </Button>
  );
}

export const BackgroundTaskRow = memo(function BackgroundTaskRow({
  item,
  now,
  expanded,
  visible,
  onToggle,
  actions,
  stopState,
  finalStatus,
  onFinalStatus,
  outputTarget,
  environmentService,
  localSummary,
}: {
  item: BackgroundTaskItem;
  now: number;
  expanded: boolean;
  visible: boolean;
  onToggle: (key: string) => void;
  actions: BackgroundTaskRowActions;
  stopState: { pending: boolean; error?: string } | undefined;
  finalStatus: string | null;
  onFinalStatus: (key: string, status: string | null) => void;
  outputTarget: BackgroundTaskOutputTarget;
  environmentService: IEnvironmentService | null;
  localSummary?: BackgroundTaskLocalSummary;
}) {
  const { intl } = useOrvletIntl();
  const kindLabel = intl.formatMessage({
    id:
      item.kind === "environment"
        ? `backgroundTasks.kind.${item.environment?.runKind ?? "action"}`
        : `backgroundTasks.kind.${item.kind}`,
  });
  const title =
    item.title ||
    (item.kind === "workflow" ? intl.formatMessage({ id: "backgroundTasks.workflowUnnamed" }) : kindLabel);
  const shownStatus = item.status === "ended" && finalStatus ? finalStatus : item.status;
  const statusKey = shownStatus === "cancelled" ? "stopped" : shownStatus;
  const statusLabel = intl.formatMessage({ id: `backgroundTasks.status.${statusKey}` });
  const elapsedMs = backgroundTaskElapsedMs(item, now);
  const elapsed = elapsedMs === null ? null : formatBackgroundTaskElapsed(elapsedMs);
  const panelId = `background-task-panel-${item.key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const handleFinalStatus = useMemo(
    () => (status: string | null) => onFinalStatus(item.key, status),
    [item.key, onFinalStatus],
  );
  const exitCode = item.environment?.exitCode;
  const tokenLabel = item.tokens !== undefined ? formatBackgroundTaskTokens(item.tokens) : null;

  return (
    <li
      data-testid="background-task-row"
      data-background-task-key={item.key}
      data-background-task-status={shownStatus}
      {...(item.parentKey ? { "data-background-task-parent": item.parentKey } : {})}
      style={item.depth ? { marginLeft: `${Math.min(item.depth, 6) * 16}px` } : undefined}
      className="rounded-lg"
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        aria-label={intl.formatMessage(
          { id: "backgroundTasks.rowLabel" },
          { kind: kindLabel, title, status: statusLabel },
        )}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-2 text-left text-ui-base hover:bg-surface-hover"
        onClick={() => onToggle(item.key)}
      >
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 text-foreground-subtlest transition-transform", expanded && "rotate-90")}
        />
        <KindIcon item={item} />
        <span className="min-w-0 flex-1 truncate text-foreground" title={item.command ?? title}>
          {title}
        </span>
        {item.kind === "agent" && (item.model || item.effort) ? (
          <span data-testid="background-task-model-effort" className="shrink-0 truncate text-ui-sm text-foreground-subtlest">
            {[item.model, item.effort].filter(Boolean).join(" · ")}
          </span>
        ) : null}
        <span className={cn("inline-flex shrink-0 items-center gap-1 text-ui-sm", statusTone(shownStatus))}>
          {shownStatus === "running" ? <LoaderCircleIcon aria-hidden className="size-3 animate-spin" /> : null}
          {statusLabel}
          {item.stoppedBy === "agent" && shownStatus === "stopped" ? (
            <span data-testid="background-task-stopped-by-agent" className="text-foreground-subtle">
              {" · by agent"}
            </span>
          ) : null}
        </span>
        {tokenLabel ? (
          <span
            data-testid="background-task-tokens"
            className="shrink-0 font-mono text-ui-sm tabular-nums text-foreground-subtlest"
          >
            {tokenLabel}
          </span>
        ) : null}
        {elapsed ? (
          <span
            className="shrink-0 font-mono text-ui-sm tabular-nums text-foreground-subtlest"
            aria-label={intl.formatMessage({ id: "backgroundTasks.elapsed" }, { elapsed })}
          >
            {elapsed}
          </span>
        ) : null}
      </button>
      <div
        id={panelId}
        hidden={!expanded}
        className={cn(expanded ? "flex" : "hidden", "flex-col gap-2 px-2 pb-3 pl-9")}
      >
        {item.kind === "command" ? (
          <CommandOutput
            item={item}
            target={outputTarget}
            expanded={expanded}
            visible={visible}
            onFinalStatus={handleFinalStatus}
          />
        ) : null}
        {expanded ? (
          <>
          {item.command ? (
            <code className="block truncate font-mono text-ui-sm text-foreground-subtle" title={item.command}>
              $ {item.command}
            </code>
          ) : null}
          {item.model && item.kind === "agent" ? (
            <span data-testid="background-task-model" className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "backgroundTasks.model" }, { model: item.model })}
              {item.effort ? ` · ${intl.formatMessage({ id: "backgroundTasks.effort" }, { effort: item.effort })}` : ""}
            </span>
          ) : null}
          {item.kind === "agent" && item.agent ? (
            <div className="flex flex-col gap-1 rounded-md bg-surface px-2 py-1.5" data-testid="background-task-local-summary">
              {localSummary?.text ? (
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-ui-sm leading-5 text-foreground">
                  {localSummary.text}
                </pre>
              ) : localSummary?.busy ? (
                <span className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "backgroundTasks.summary.busy" })}</span>
              ) : localSummary?.error ? (
                <span role="alert" className="text-ui-sm text-destructive">
                  {intl.formatMessage({ id: "backgroundTasks.summary.failed" }, { reason: localSummary.error })}
                </span>
              ) : (
                <span className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "backgroundTasks.summary.hint" })}</span>
              )}
              <div className="flex items-center gap-2">
                {actions.onSummarizeLocally ? (
                  <ActionButton testId="background-task-summarize" onClick={() => actions.onSummarizeLocally?.(item)}>
                    {intl.formatMessage({ id: localSummary?.text ? "backgroundTasks.summary.again" : "backgroundTasks.summary.local" })}
                  </ActionButton>
                ) : null}
                {localSummary?.text ? (
                  <span className="text-ui-xs text-foreground-subtlest">{intl.formatMessage({ id: "backgroundTasks.summary.localNote" })}</span>
                ) : null}
              </div>
            </div>
          ) : null}
          {item.kind === "workflow" && (item.phases?.length || item.agents?.length) ? (
            <WorkflowBreakdown phases={item.phases ?? []} agents={item.agents ?? []} now={now} />
          ) : null}
          {item.kind === "pull-request" && item.pullRequest ? (
            <span className="text-ui-sm text-foreground-subtle">{item.pullRequest.label}</span>
          ) : null}
          {item.kind === "environment" && item.environment ? (
            <EnvironmentOutput service={environmentService} runId={item.environment.runId} />
          ) : null}
          {typeof exitCode === "number" && item.status !== "running" ? (
            <span className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "backgroundTasks.exitCode" }, { code: String(exitCode) })}
            </span>
          ) : null}
          {item.environment?.error ? (
            <span className="text-ui-sm text-destructive">{item.environment.error}</span>
          ) : null}
          {stopState?.error ? (
            <span role="alert" className="text-ui-sm text-destructive">
              {intl.formatMessage({ id: "backgroundTasks.stopFailed" }, { reason: stopState.error })}
            </span>
          ) : null}
          <div className="flex flex-wrap items-center gap-1">
            {actions.onStop ? (
              <ActionButton
                testId="background-task-stop"
                disabled={stopState?.pending}
                onClick={() => actions.onStop?.(item)}
              >
                {intl.formatMessage({
                  id: stopState?.pending ? "backgroundTasks.action.stopping" : "backgroundTasks.action.stop",
                })}
              </ActionButton>
            ) : null}
            {actions.onRestart ? (
              <ActionButton testId="background-task-restart" onClick={() => actions.onRestart?.(item)}>
                {intl.formatMessage({ id: "backgroundTasks.action.restart" })}
              </ActionButton>
            ) : null}
            {actions.onRemove ? (
              <ActionButton testId="background-task-remove" onClick={() => actions.onRemove?.(item)}>
                {intl.formatMessage({ id: "backgroundTasks.action.remove" })}
              </ActionButton>
            ) : null}
            {actions.onOpenOutput ? (
              <ActionButton testId="background-task-open" onClick={() => actions.onOpenOutput?.(item)}>
                {intl.formatMessage({
                  id:
                    item.kind === "agent"
                      ? "backgroundTasks.action.openAgent"
                      : item.kind === "workflow"
                        ? "backgroundTasks.action.openWorkflow"
                        : item.kind === "pull-request"
                          ? "backgroundTasks.action.openPullRequest"
                          : "backgroundTasks.action.openOutput",
                })}
              </ActionButton>
            ) : null}
            {actions.onOpenInBrowser ? (
              <ActionButton testId="background-task-browser" onClick={() => actions.onOpenInBrowser?.(item)}>
                <GlobeIcon aria-hidden className="size-3.5" />
                {intl.formatMessage({ id: "backgroundTasks.action.openInBrowser" })}
              </ActionButton>
            ) : null}
            {actions.onCopyCommand ? (
              <ActionButton testId="background-task-copy" onClick={() => actions.onCopyCommand?.(item)}>
                {intl.formatMessage({ id: "backgroundTasks.action.copyCommand" })}
              </ActionButton>
            ) : null}
            {actions.onOpenInTerminal ? (
              <ActionButton testId="background-task-terminal" onClick={() => actions.onOpenInTerminal?.(item)}>
                {intl.formatMessage({ id: "backgroundTasks.action.openInTerminal" })}
              </ActionButton>
            ) : null}
          </div>
          </>
        ) : null}
      </div>
    </li>
  );
});
