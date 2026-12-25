import { useCallback, useEffect, useId, useState } from "react";
import { Loader2 } from "lucide-react";
import type {
  OrvletMcpInspectCallToolResult,
  OrvletMcpInspectResult,
} from "@orvlet/shared";
import type { IMcpSyncService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { Textarea } from "@/components/ui/textarea.js";
import { logger } from "@/logger.js";
import { FlaggedDefinitionPanel, type SetToolExposure } from "@/settings/McpFlaggedDefinitionPanel.js";
import { ToolDefinitionChangePanel } from "@/settings/McpToolDefinitionChangePanel.js";
import { AlwaysLoadControl, AlwaysLoadSummary, type SetToolAlwaysLoad } from "@/settings/McpAlwaysLoadControl.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export type { SetToolExposure } from "@/settings/McpFlaggedDefinitionPanel.js";
export type { SetToolAlwaysLoad } from "@/settings/McpAlwaysLoadControl.js";

/**
 * MCP tool inspector (specs/mcp-server-mode.md, "Part 2"): a connected server's tools, resources
 * and prompts with their schemas, and one hand-run tool call. The call follows the project's rules:
 * a deny rule refuses it, an allow rule runs it, anything else asks here first ("Run once").
 */

type InspectorService = Pick<
  IMcpSyncService,
  "inspectWorkspaceMcpServer" | "callWorkspaceMcpToolFromInspector" | "approveWorkspaceMcpToolDefinition"
>;

export interface McpInspectorTarget {
  serverName: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function JsonBlock({ value, testId, label }: { value: unknown; testId?: string; label: string }) {
  // Scrollable, so it takes keyboard focus (arrow keys scroll it) and has a name.
  return (
    <pre
      className="max-h-80 overflow-auto rounded-lg border border-border bg-background p-3 font-mono text-ui-sm text-foreground select-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
      data-testid={testId}
      tabIndex={0}
      role="region"
      aria-label={label}
    >
      {pretty(value)}
    </pre>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function RunToolPanel({
  service,
  target,
  tools,
}: {
  service: InspectorService;
  target: McpInspectorTarget;
  tools: OrvletMcpInspectResult["tools"];
}) {
  const [toolName, setToolName] = useState(tools[0]?.name ?? "");
  const [argumentsText, setArgumentsText] = useState("{}");
  const [running, setRunning] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [confirmTitle, setConfirmTitle] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<OrvletMcpInspectCallToolResult | { outcome: "error"; message: string } | null>(null);
  const confirmTitleId = useId();
  const confirmTextId = useId();

  const run = async (confirmed: boolean) => {
    const call = service.callWorkspaceMcpToolFromInspector;
    if (!call || !toolName) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(argumentsText || "{}");
    } catch (error) {
      setParseError(`The arguments are not valid JSON: ${errorMessage(error)}`);
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setParseError("The arguments must be a JSON object.");
      return;
    }
    setParseError(null);
    setRunning(true);
    try {
      const result = await call({
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        serverName: target.serverName,
        toolName,
        arguments: parsed as Record<string, unknown>,
        confirmed,
      });
      if (result.outcome === "confirm") {
        setConfirmTitle(result.title);
        setOutcome(null);
      } else {
        setConfirmTitle(null);
        setOutcome(result);
      }
    } catch (error) {
      logger.warn("[mcp-inspector] tool call failed", { error: errorMessage(error) });
      setConfirmTitle(null);
      setOutcome({ outcome: "error", message: errorMessage(error) });
    } finally {
      setRunning(false);
    }
  };

  if (tools.length === 0) return <p className="text-ui-base text-foreground-subtle">This server offers no tools.</p>;

  return (
    <div className="space-y-3" data-testid="mcp-inspector-run">
      <label className="block space-y-1">
        <span className="text-ui-sm text-foreground-subtle">Tool</span>
        <Select value={toolName} onValueChange={(nextValue) => {
            setToolName(nextValue);
            setConfirmTitle(null);
            setOutcome(null);
          }}>
<SelectTrigger size="sm" className="h-7 w-full" data-testid="mcp-inspector-tool-select">
<SelectValue />
</SelectTrigger>
<SelectContent>
          {tools.map((tool) => (
            <SelectItem value={tool.name} key={tool.name}>
              {tool.name}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
      </label>
      <label className="block space-y-1">
        <span className="text-ui-sm text-foreground-subtle">Arguments (JSON)</span>
        <Textarea
          className="min-h-28 font-mono text-ui-sm"
          value={argumentsText}
          spellCheck={false}
          onChange={(event) => {
            setArgumentsText(event.target.value);
            setConfirmTitle(null);
          }}
          data-testid="mcp-inspector-arguments"
        />
      </label>
      {parseError ? <p className="text-ui-sm text-destructive" role="alert">{parseError}</p> : null}
      {confirmTitle ? (
        <div
          className="space-y-2 rounded-lg border border-border bg-card p-3"
          role="group"
          aria-labelledby={confirmTitleId}
          aria-describedby={confirmTextId}
          data-testid="mcp-inspector-confirm"
        >
          <p id={confirmTitleId} className="text-ui-base font-medium text-foreground">{confirmTitle}</p>
          <p id={confirmTextId} className="text-ui-sm text-foreground-subtle">
            MCP tools can read or change data wherever the server reaches. No rule of this project allows this tool,
            so Orvlet asks first. Nothing runs until you choose.
          </p>
          <div className="flex gap-2">
            {/* Focus moves to the decision, so keyboard users land on it when it appears. */}
            <Button size="sm" disabled={running} autoFocus onClick={() => void run(true)} data-testid="mcp-inspector-run-once">
              Run once
            </Button>
            <Button size="sm" variant="outline" disabled={running} onClick={() => setConfirmTitle(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button size="sm" disabled={running || !toolName} onClick={() => void run(false)} data-testid="mcp-inspector-run-button">
          {running ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
          Run
        </Button>
      )}
      {outcome?.outcome === "denied" ? (
        <p className="text-ui-base text-foreground-subtle" role="status" data-testid="mcp-inspector-denied">
          {outcome.message}
        </p>
      ) : null}
      {outcome?.outcome === "error" ? (
        <p className="text-ui-base text-destructive" role="alert">
          {outcome.message}
        </p>
      ) : null}
      {outcome?.outcome === "done" ? (
        <div className="space-y-1">
          <p className="text-ui-sm text-foreground-subtle">Raw result ({outcome.durationMs} ms)</p>
          <JsonBlock value={outcome.result} testId="mcp-inspector-result" label="Raw tool result" />
        </div>
      ) : null}
    </div>
  );
}

/** The inspector's tabs (tools, resources, prompts, run a tool) for a loaded server. */
export function McpInspectorTabs({
  data,
  target,
  service,
  onSetToolExposure,
  onSetToolAlwaysLoad,
  onChanged = () => undefined,
}: {
  data: OrvletMcpInspectResult;
  target: McpInspectorTarget;
  service: InspectorService;
  onSetToolExposure?: SetToolExposure;
  onSetToolAlwaysLoad?: SetToolAlwaysLoad;
  onChanged?: () => void;
}) {
  return (
    <Tabs defaultValue="tools" className="min-h-0">
      <TabsList aria-label={`${target.serverName} details`}>
        <TabsTrigger value="tools">Tools ({data.tools.length})</TabsTrigger>
        <TabsTrigger value="resources">
          Resources ({data.resources.length + data.resourceTemplates.length})
        </TabsTrigger>
        <TabsTrigger value="prompts">Prompts ({data.prompts.length})</TabsTrigger>
        <TabsTrigger value="run">Run a tool</TabsTrigger>
      </TabsList>
      <TabsContent value="tools" className="max-h-[60vh] space-y-4 overflow-auto" data-testid="mcp-inspector-tools">
        {data.tools.length === 0 ? <p className="text-ui-base text-foreground-subtle">This server offers no tools.</p> : null}
        <AlwaysLoadSummary tools={data.tools} />
        {data.tools.map((tool) => (
          <section key={tool.name} className="space-y-2">
            <h3 className="font-mono text-ui-base font-medium text-foreground">{tool.name}</h3>
            <ToolDefinitionChangePanel
              tool={tool}
              serverName={target.serverName}
              workspacePath={target.workspacePath}
              {...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {})}
              service={service}
              onChanged={onChanged}
            />
            <FlaggedDefinitionPanel tool={tool} onSetToolExposure={onSetToolExposure} onChanged={onChanged} />
            <AlwaysLoadControl tool={tool} onSetAlwaysLoad={onSetToolAlwaysLoad} onChanged={onChanged} />
            {tool.description ? <p className="text-ui-sm text-foreground-subtle">{tool.description}</p> : null}
            {tool.annotations ? <JsonBlock value={{ annotations: tool.annotations }} label={`${tool.name} annotations`} /> : null}
            <JsonBlock
              value={{ inputSchema: tool.inputSchema, ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}) }}
              label={`${tool.name} schema`}
            />
          </section>
        ))}
      </TabsContent>
      <TabsContent value="resources" className="max-h-[60vh] space-y-3 overflow-auto">
        {!data.capabilities.resources ? (
          <p className="text-ui-base text-foreground-subtle">This server does not offer resources.</p>
        ) : (
          <JsonBlock
            value={{ resources: data.resources, resourceTemplates: data.resourceTemplates }}
            testId="mcp-inspector-resources"
            label="Resources"
          />
        )}
        {data.errors
          .filter((entry) => entry.part === "resources")
          .map((entry, index) => (
            <p key={index} className="text-ui-sm text-destructive">
              {entry.error}
            </p>
          ))}
      </TabsContent>
      <TabsContent value="prompts" className="max-h-[60vh] space-y-3 overflow-auto">
        {!data.capabilities.prompts ? (
          <p className="text-ui-base text-foreground-subtle">This server does not offer prompts.</p>
        ) : (
          <JsonBlock value={data.prompts} testId="mcp-inspector-prompts" label="Prompts" />
        )}
        {data.errors
          .filter((entry) => entry.part === "prompts")
          .map((entry, index) => (
            <p key={index} className="text-ui-sm text-destructive">
              {entry.error}
            </p>
          ))}
      </TabsContent>
      <TabsContent value="run" className="max-h-[60vh] overflow-auto">
        <RunToolPanel key={target.serverName} service={service} target={target} tools={data.tools} />
      </TabsContent>
    </Tabs>
  );
}

export function McpInspectorDialog({
  target,
  service,
  onOpenChange,
  onSetToolExposure,
  onSetToolAlwaysLoad,
}: {
  target: McpInspectorTarget | null;
  service: InspectorService;
  onOpenChange: (open: boolean) => void;
  onSetToolExposure?: SetToolExposure;
  onSetToolAlwaysLoad?: SetToolAlwaysLoad;
}) {
  const [data, setData] = useState<OrvletMcpInspectResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    const inspect = service.inspectWorkspaceMcpServer;
    if (!target || !inspect) return;
    setLoading(true);
    setError(null);
    try {
      setData(
        await inspect({
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          serverName: target.serverName,
        }),
      );
    } catch (loadError) {
      setData(null);
      setError(errorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, [service, target]);

  useEffect(() => {
    setData(null);
    if (target) void load();
  }, [load, target]);

  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(760px,calc(100vw-2rem))] max-w-none" data-testid="mcp-inspector-dialog">
        <DialogTitle className="text-ui-lg font-medium text-foreground">
          {target ? `Inspect ${target.serverName}` : "Inspect"}
        </DialogTitle>
        {loading ? (
          <div className="flex items-center gap-2 text-ui-base text-foreground-subtle" role="status">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" /> Loading…
          </div>
        ) : null}
        {error ? (
          <div className="space-y-2">
            <p className="text-ui-base text-foreground-subtle" role="status" data-testid="mcp-inspector-error">
              {error}
            </p>
            <Button size="sm" variant="outline" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        ) : null}
        {data && target ? (
          <McpInspectorTabs
            data={data}
            target={target}
            service={service}
            {...(onSetToolExposure ? { onSetToolExposure } : {})}
            {...(onSetToolAlwaysLoad ? { onSetToolAlwaysLoad } : {})}
            onChanged={() => void load()}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
