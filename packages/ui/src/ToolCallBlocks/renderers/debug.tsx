import { Bug } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { describeDebugInput, parseDebugToolResult, type DebugResultSection } from "@/lib/debugToolResult.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import { ToolLayout } from "../ToolLayout.js";
import type { ToolCallBlockRenderContext } from "../shared.js";

export const DEBUG_TOOL_NAME = "Debug";

const DEBUG_TOOL_ICON = <Bug className="size-4 shrink-0 text-foreground-subtle" />;

export function isDebugToolCall(toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"]): boolean {
  return toolCall.toolName === DEBUG_TOOL_NAME;
}

function readInput(toolCall: ToolCallBlockRenderContext["toolCallNode"]["toolCall"]): unknown {
  if (toolCall.input !== undefined && toolCall.input !== null) return toolCall.input;
  const raw = toolCall.raw as Record<string, unknown> | undefined;
  return raw?.rawInput ?? raw?.input;
}

function Section({ section }: { section: DebugResultSection }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <div className="text-ui-xs text-foreground-subtlest">{section.title}</div>
      {section.kind === "stack" ? (
        <ol className="space-y-0.5">
          {section.frames.map((frame, index) => (
            <li key={`${frame.id}-${index}`} className="flex min-w-0 items-baseline gap-x-2 font-mono text-ui-sm">
              <span className={index === 0 ? "shrink-0 text-foreground" : "shrink-0 text-foreground-subtle"}>{frame.name}</span>
              {frame.location ? <span className="min-w-0 truncate text-foreground-subtlest">{frame.location}</span> : null}
            </li>
          ))}
        </ol>
      ) : section.kind === "variables" ? (
        <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-0.5 font-mono text-ui-sm">
          {section.variables.map((variable, index) => (
            <div key={`${variable.name}-${index}`} className="contents">
              <dt className="min-w-0 truncate text-foreground-subtle" title={variable.type}>
                {variable.name}
                {variable.type ? <span className="text-foreground-subtlest"> {variable.type}</span> : null}
              </dt>
              <dd className="min-w-0 break-all text-foreground">{variable.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-surface px-3 py-2 font-mono text-ui-sm text-foreground-subtle">
          {section.lines.join("\n")}
        </pre>
      )}
    </div>
  );
}

/**
 * Debug tool card (specs/debugging.md "Desktop card"): the summary names the action and its
 * subject; the body shows where the program stopped, the stack and the variables. The text is the
 * same result the model received, so nothing on the card is invented.
 */
export function DebugToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useOrvletIntl();
  const { toolCall } = context.toolCallNode;
  const input = useMemo(() => describeDebugInput(readInput(toolCall)), [toolCall]);
  const outputText = typeof toolCall.output === "string" ? toolCall.output : "";
  const failed = toolCall.status === "failed";
  const result = useMemo(() => (outputText && !failed ? parseDebugToolResult(outputText) : null), [failed, outputText]);

  const actionLabel = intl.formatMessage({ id: `chat.toolCall.debug.action.${input.action}` });
  const kindLabel = intl.formatMessage({ id: context.isRunning ? "chat.toolCall.debug.running" : "chat.toolCall.debug.kind" });
  const header = result?.header;
  const location =
    header?.path && header.line
      ? header.frame
        ? intl.formatMessage({ id: "chat.toolCall.debug.stoppedAtFrame" }, { location: `${header.path}:${header.line}`, frame: header.frame })
        : intl.formatMessage({ id: "chat.toolCall.debug.stoppedAt" }, { location: `${header.path}:${header.line}` })
      : undefined;

  const primaryText = useMemo(
    () => (
      <span className="min-w-0 truncate text-foreground-subtlest">
        {input.subject ? `${actionLabel} · ${input.subject}` : actionLabel}
      </span>
    ),
    [actionLabel, input.subject],
  );

  const hasBody = result !== null && (result.header !== undefined || result.notes.length > 0 || result.sections.length > 0);
  const renderContent = useCallback(() => {
    if (!result) return null;
    return (
      <div className="mb-2 space-y-2" data-debug-result="true">
        {header ? (
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage(
              { id: "chat.toolCall.debug.session" },
              { id: header.sessionId, adapter: header.adapter, state: header.state },
            )}
            {header.reason ? ` · ${header.reason}` : ""}
            {header.exitCode !== undefined ? ` · ${intl.formatMessage({ id: "chat.toolCall.debug.exitCode" }, { code: header.exitCode })}` : ""}
            {location ? <span className="block font-mono text-foreground">{location}</span> : null}
          </div>
        ) : null}
        {result.notes.map((note, index) => (
          <p key={index} className="text-ui-sm text-foreground-subtle">
            {note}
          </p>
        ))}
        {result.sections.map((section, index) => (
          <Section key={`${section.title}-${index}`} section={section} />
        ))}
      </div>
    );
  }, [header, intl, location, result]);

  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={DEBUG_TOOL_ICON}
        showIcon={context.showIcon !== false}
        canToggle={hasBody && (context.canToggle ?? true)}
        forceOpen={hasBody && (context.forceOpen ?? false)}
        kindLabel={context.kindLabelOverride ?? kindLabel}
        sourceLabel={context.sourceLabel}
        primaryText={primaryText}
        statusLabel={context.statusLabel}
        statusTooltip={context.errorText}
        showFailureStatus={failed}
        isRunning={context.isRunning}
        title={toolCall.title}
        renderContent={hasBody ? renderContent : undefined}
      />
      <ToolSnapshotFieldNotice
        refs={toolCall.snapshotRefs ?? []}
        onLoadFullToolCallFields={
          context.onLoadFullToolCallFields ? () => context.onLoadFullToolCallFields?.(toolCall.toolId) : undefined
        }
      />
    </>
  );
}
