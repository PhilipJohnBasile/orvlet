import { getExecuteContentParts, isPlainRecord, readExecuteOutput } from "@/ToolCallBlocks/renderers/executeCommandText.js";
import { ToolOutputRecording } from "@/terminal/ToolOutputRecording.js";
import { ExecuteOutput } from "@/ToolCallBlocks/renderers/ExecuteOutput.js";
import { ActivityIcon, SquareTerminalIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useCallback, useMemo } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import { ToolLayout } from "../ToolLayout.js";
import type { ToolCallBlockRenderContext } from "../shared.js";
import { maskSecretsForDisplay } from "@orvlet/shared/secret-display-mask";
import { SecretMaskNotice, useSecretReveal } from "../secretReveal.js";
import { countMaskedSurfaces } from "../secretDisplayCount.js";

const EXECUTE_TOOL_ICON = <SquareTerminalIcon className="size-4 shrink-0 text-foreground-subtle" />;

export function getExecuteSecondaryText(input: unknown): string | undefined {
  if (typeof input === "string") {
    const trimmed = input.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  if (Array.isArray(input) && input.every((item) => typeof item === "string")) {
    const parts = input.map((item) => item.trim()).filter(Boolean);
    if (parts.length === 0) {
      return undefined;
    }

    const shellCommandIndex = parts.findIndex((part) => part === "-lc");
    if (shellCommandIndex >= 0 && parts[shellCommandIndex + 1]) {
      return parts[shellCommandIndex + 1];
    }

    return parts.join(" ");
  }

  if (typeof input !== "object" || input === null) {
    return undefined;
  }

  const record = input as Record<string, unknown>;
  const parsedCommand = record.parsed_cmd;
  if (Array.isArray(parsedCommand)) {
    for (const item of parsedCommand) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0) {
          return trimmed;
        }
        continue;
      }

      if (typeof item !== "object" || item === null) {
        continue;
      }

      const parsedRecord = item as Record<string, unknown>;
      if (typeof parsedRecord.cmd === "string" && parsedRecord.cmd.trim().length > 0) {
        return parsedRecord.cmd.trim();
      }
    }
  }

  for (const key of ["command", "cmd", "script", "parsed_cmd"] as const) {
    const candidate = record[key];
    if (typeof candidate !== "string") {
      continue;
    }

    const trimmed = candidate.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }

  return undefined;
}

const BACKGROUND_COMMAND_ID_PATTERN = /Command running in background with ID: (\S+?)\.(?:\s|$)/;

/**
 * Whether a Bash call started a background command, and its work id when the result names it
 * (specs/background-tasks.md, "Open in Background tasks").
 */
export function readBackgroundCommandLaunch(
  input: unknown,
  resultText: string | null | undefined,
): { workId?: string } | null {
  const match = resultText ? BACKGROUND_COMMAND_ID_PATTERN.exec(resultText) : null;
  if (match?.[1]) return { workId: match[1] };
  const record = isPlainRecord(input) ? input : null;
  return record?.run_in_background === true || record?.runInBackground === true ? {} : null;
}

export function ExecuteToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useOrvletIntl();
  const { toolCallNode, isRunning, statusLabel, errorText, isOfficeMode = false } = context;
  const { toolCall } = toolCallNode;
  const secondaryText = getExecuteSecondaryText(toolCall.input);
  const contentParts = getExecuteContentParts(toolCall.input);
  const { resultText, outputPreview, failureVisibleText, outputRawText } = useMemo(
    () => readExecuteOutput(toolCall, isRunning, errorText),
    [toolCall, isRunning, errorText],
  );
  const backgroundLaunch = useMemo(
    () =>
      context.onOpenInBackgroundTasks && toolCall.status !== "failed"
        ? readBackgroundCommandLaunch(toolCall.input, resultText)
        : null,
    [context.onOpenInBackgroundTasks, resultText, toolCall.input, toolCall.status],
  );
  const onOpenInBackgroundTasks = context.onOpenInBackgroundTasks;
  // Conversation cards mask secrets; permission previews show the exact command for approval
  // (specs/secret-display-masking.md). Execution and storage are unchanged.
  const reveal = useSecretReveal();
  const isApprovalPreview = context.isApprovalPreview === true;
  const displayRevealed = isApprovalPreview || reveal.revealed;
  const masked = useMemo(
    () => ({
      command: maskSecretsForDisplay(contentParts.executionCommand ?? ""),
      secondary: maskSecretsForDisplay(secondaryText ?? ""),
      title: maskSecretsForDisplay(toolCall.title ?? ""),
      output: maskSecretsForDisplay(outputRawText),
      failure: maskSecretsForDisplay(failureVisibleText ?? ""),
    }),
    [contentParts.executionCommand, failureVisibleText, outputRawText, secondaryText, toolCall.title],
  );
  const maskedCount = countMaskedSurfaces([[contentParts.executionCommand ?? "", masked.command.masked],
    [secondaryText ?? "", masked.secondary.masked], [toolCall.title ?? "", masked.title.masked],
    [outputRawText, masked.output.masked], [failureVisibleText ?? "", masked.failure.masked]]);
  const shown = (raw: string | undefined, value: { text: string }) => raw === undefined ? undefined : displayRevealed ? raw : value.text;
  const shownCommand = shown(contentParts.executionCommand, masked.command);
  const shownSecondary = shown(secondaryText, masked.secondary);
  const shownTitle = shown(toolCall.title ?? undefined, masked.title);
  const shownOutput = displayRevealed ? outputRawText : masked.output.text;
  const shownFailure = shown(failureVisibleText, masked.failure);
  const secondaryTextNode = useMemo(
    // The recovery command It is a resume of the original text, used UI sans to be consistent with the same line of documents;
    // The full order after the launch remains font-mono, Easy to read and copy technical content.
    () => <code className="truncate font-sans">{shownSecondary}</code>,
    [shownSecondary],
  );
  const renderContent = useCallback(
    () => (
      <div className="space-y-3 mb-2 rounded-xl border border-border bg-panel px-4 py-3">
        <div className="space-y-1">
          <div className="flex items-start gap-2 font-sans text-ui-base text-foreground">
            <span className="shrink-0 text-foreground-subtle">$</span>
            <pre className="min-w-0 flex-1 block max-h-15 overflow-over truncate whitespace-pre-wrap break-words">
              {shownCommand}
            </pre>
          </div>
        </div>

        {isApprovalPreview ? null : <SecretMaskNotice masked={maskedCount} reveal={reveal} />}

        {backgroundLaunch && onOpenInBackgroundTasks ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="execute-open-background-tasks"
            className="-ml-1.5 text-foreground-subtle"
            onClick={() => onOpenInBackgroundTasks(backgroundLaunch.workId)}
          >
            <ActivityIcon aria-hidden className="size-3.5" />
            {intl.formatMessage({ id: "backgroundTasks.openInBackgroundTasks" })}
          </Button>
        ) : null}

        {outputPreview || failureVisibleText || resultText ? (
          <ExecuteOutput text={shownOutput} running={isRunning} />
        ) : (
          !isRunning && (
            <div className="space-y-1">
              <p className="font-mono text-ui-base text-foreground-subtle">
                {intl.formatMessage({
                  id: "chat.toolCall.execute.noOutput",
                })}
              </p>
            </div>
          )
        )}
      </div>
    ),
    [
      backgroundLaunch,
      shownCommand,
      shownOutput,
      maskedCount,
      reveal,
      isApprovalPreview,
      failureVisibleText,
      intl,
      isRunning,
      onOpenInBackgroundTasks,
      resultText,
      outputPreview,
    ],
  );

  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={EXECUTE_TOOL_ICON}
        showIcon={context.showIcon !== false}
        canToggle={!isOfficeMode && (context.canToggle ?? true)}
        forceOpen={!isOfficeMode && (context.forceOpen ?? false)}
        hideSecondaryTextWhenOpen
        kindLabel={
          (isOfficeMode
            ? intl.formatMessage({
                id: isRunning
                  ? "chat.toolCall.execute.running"
                  : "chat.toolCall.execute.conciseCompleted",
              })
            : context.kindLabelOverride) ??
          intl.formatMessage({
            id: isRunning ? "chat.toolCall.execute.running" : "chat.toolCall.kind.terminal",
          })
        }
        sourceLabel={context.sourceLabel}
        primaryText={
          isOfficeMode || secondaryText
            ? null
            : (shownTitle ??
              toolCall.kind ??
              intl.formatMessage({ id: "chat.toolCall.execute.execute" }))
        }
        secondaryText={isOfficeMode ? undefined : secondaryTextNode}
        statusLabel={statusLabel}
        statusTooltip={isOfficeMode ? undefined : shownFailure}
        showFailureStatus={toolCall.status === "failed"}
        isRunning={isRunning}
        title={isOfficeMode ? undefined : shownTitle}
        renderContent={renderContent}
      />
      {!isOfficeMode && context.recordingScope ? (
        <ToolOutputRecording
          scope={context.recordingScope}
          toolId={toolCall.toolId}
          command={masked.command.text}
          output={masked.output.text}
          running={toolCall.status === "in_progress"}
        />
      ) : null}
      {!isOfficeMode ? (
        <ToolSnapshotFieldNotice
          refs={toolCall.snapshotRefs ?? []}
          onLoadFullToolCallFields={
            context.onLoadFullToolCallFields
              ? () => context.onLoadFullToolCallFields?.(toolCall.toolId)
              : undefined
          }
        />
      ) : null}
      {/* <pre className="text-[8px]">{JSON.stringify(toolCall, null, 2)}</pre> */}
    </>
  );
}
