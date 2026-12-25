import { useEffect } from "react";
import { AppWindowIcon, SparklesIcon } from "lucide-react";
import { getArtifactKindForPath } from "@orvlet/shared/artifacts";
import { isDocArtifactPath } from "@/doc-artifact/docArtifactEntry.js";
import { Button } from "@/components/ui/button.js";
import { useArtifactOpener } from "./ArtifactOpenerContext.js";
import { McpAppInlineSlot } from "./McpAppLiveLayer.js";
import { mcpAppToolInputStore } from "./mcpAppToolInputStore.js";
import { mcpAppInstanceMatchesToolCall, useMcpAppLiveInstances } from "./mcpAppLiveInstances.js";

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

function joinPath(base: string | undefined, path: string): string {
  if (isAbsolutePath(path) || !base) return path;
  return `${base.replace(/[\\/]+$/, "")}/${path.replace(/^\.\//, "")}`;
}

/** "Open as artifact" next to a Write/Edit result for HTML, SVG, Markdown, Mermaid or images. */
export function OpenArtifactAction(props: {
  filePaths: ReadonlyArray<string | null | undefined>;
  basePath?: string;
  disabled?: boolean;
}) {
  const opener = useArtifactOpener();
  if (!opener?.available || props.disabled) return null;
  const paths = [...new Set(props.filePaths.filter((path): path is string => Boolean(path)))].filter(
    (path) => getArtifactKindForPath(path) !== null || isDocArtifactPath(path),
  );
  if (paths.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1 pb-1 pl-6" data-testid="open-artifact-actions">
      {paths.slice(0, 4).map((path) => {
        const absolute = joinPath(props.basePath, path);
        const title = absolute.split(/[\\/]/).pop() ?? absolute;
        const target = isDocArtifactPath(absolute)
          ? { kind: "doc" as const, path: absolute, title }
          : { kind: "file" as const, path: absolute, title };
        return (
          <Button
            key={absolute}
            size="xs"
            variant="ghost"
            data-testid="open-artifact"
            onClick={() => opener.open(target)}
          >
            <SparklesIcon className="size-3.5" />
            Open as artifact{paths.length > 1 ? `: ${title}` : ""}
          </Button>
        );
      })}
    </div>
  );
}

interface McpAppDisplay {
  serverName: string;
  toolName: string;
  appResourceUri?: string;
  externalAppId?: string;
  appStructuredContentJson?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readMcpAppDisplay(raw: unknown): McpAppDisplay | null {
  if (typeof raw !== "object" || raw === null) return null;
  const display = (raw as { display?: unknown }).display;
  if (typeof display !== "object" || display === null) return null;
  const record = display as Record<string, unknown>;
  if (
    record.kind !== "mcp_tool" ||
    (record.externalAppId !== undefined && (typeof record.externalAppId !== "string" || !/^acp_[a-f0-9]{32}$/u.test(record.externalAppId))) ||
    typeof record.serverName !== "string" ||
    typeof record.toolName !== "string" ||
    typeof record.appResourceUri !== "string" ||
    !record.appResourceUri.startsWith("ui://")
  ) {
    return null;
  }
  return record as unknown as McpAppDisplay;
}

/** "Open app from <server>" on an MCP tool result that links a `ui://` resource. */
export function OpenMcpAppAction(props: {
  toolCallId: string;
  raw: unknown;
  input: unknown;
  output: unknown;
  failed: boolean;
  finished: boolean;
}) {
  const opener = useArtifactOpener();
  const display = readMcpAppDisplay(props.raw);
  const streamingInput = !props.finished && isPlainRecord(props.input) ? props.input : null;
  useEffect(() => {
    if (streamingInput) mcpAppToolInputStore.publish(props.toolCallId, streamingInput);
    else if (props.finished) mcpAppToolInputStore.clear(props.toolCallId);
  }, [props.toolCallId, props.finished, streamingInput]);
  // Row 1960: the end of the call is relayed to a waiting view by useMcpAppToolCompletion (session pane).
  // Row 1621: this row's app shown in the chat is placed over the slot under the button.
  const inline = useMcpAppLiveInstances().find(
    (instance) =>
      instance.placement === "inline" &&
      display !== null &&
      mcpAppInstanceMatchesToolCall(instance, { toolCallId: props.toolCallId, serverName: display.serverName, resourceUri: display.appResourceUri ?? "" }),
  );
  // The button is offered as soon as the call names an app tool, so the user can open the app while
  // the arguments still stream (row 1960); nothing opens by itself.
  if (!opener?.available || !display) return null;
  const input =
    typeof props.input === "object" && props.input !== null && !Array.isArray(props.input)
      ? (props.input as Record<string, unknown>)
      : {};
  return (
    <div className="pb-1 pl-6">
      <Button
        size="xs"
        variant="ghost"
        data-testid="open-mcp-app"
        onClick={() =>
          opener.open({
            kind: "mcp-app",
            sessionId: "",
            serverName: display.serverName,
            toolName: display.toolName,
            resourceUri: display.appResourceUri!,
            ...(display.externalAppId ? { externalAppId: display.externalAppId } : {}),
            toolCallId: props.toolCallId,
            toolInput: input,
            ...(typeof props.output === "string" ? { toolResultText: props.output.slice(0, 64 * 1024) } : {}),
            ...(display.appStructuredContentJson
              ? { structuredContentJson: display.appStructuredContentJson }
              : {}),
            ...(props.failed ? { toolFailed: true } : {}),
            ...(props.finished ? {} : { toolPending: true }),
          })
        }
      >
        <AppWindowIcon className="size-3.5" />
        Open app from {display.serverName}
      </Button>
      {inline ? <McpAppInlineSlot instanceKey={inline.key} /> : null}
    </div>
  );
}
