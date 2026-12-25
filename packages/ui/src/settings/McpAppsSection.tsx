// Settings → MCP Apps (specs/mcp-apps.md, "Apps page"): the MCP Apps that connected servers offer,
// opened outside a chat with the same sandbox and bridge as apps in a task.
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppWindowIcon, ArrowLeftIcon, RefreshCwIcon } from "lucide-react";
import type { OrvletMcpAppEntry } from "@orvlet/shared";
import { McpAppFrame, type McpAppSource } from "@/artifacts/McpAppView.js";
import type { McpAppCallToolResult } from "@/artifacts/mcpAppBridge.js";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { useMcpStore } from "@/store/mcpStore.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

type ListState =
  | { status: "idle" | "loading" }
  | { status: "ready"; apps: OrvletMcpAppEntry[]; connectedServers: number }
  | { status: "error"; message: string };

const PAGE_APPROVAL_TEXT =
  "Runs in an isolated sandbox without network access. Its tool calls ask you first unless a project allow rule covers them.";

function contentFromResult(result: Record<string, unknown>): McpAppCallToolResult {
  const content = Array.isArray(result.content)
    ? result.content.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    : [];
  if (content.length === 0 && typeof result.error === "string") content.push({ type: "text", text: result.error });
  return {
    content,
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
    ...(result.isError === true ? { isError: true } : {}),
  };
}

export function McpAppsSection({ workspacePath, workspaceIdentity }: { workspacePath?: string; workspaceIdentity?: string }) {
  const platform = useOptionalPlatform();
  const confirm = useConfirmDialog();
  const services = useWorkspaceServices(workspacePath ?? "", undefined, workspaceIdentity);
  const mcpSync = services.mcpSyncService;
  const [list, setList] = useState<ListState>({ status: "idle" });
  const [open, setOpen] = useState<OrvletMcpAppEntry | null>(null);
  const workspaceKey = workspaceIdentity?.trim() || workspacePath || "";

  const refresh = useCallback(async () => {
    if (!workspacePath || !mcpSync.listWorkspaceMcpApps) return;
    setList({ status: "loading" });
    const target = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
    try {
      // Same server set as Settings → MCP, so the status process keeps one set of connections.
      await useMcpStore.getState().ensureLoadedForWorkspace(workspacePath, mcpSync, workspaceIdentity);
      const mcpServers = useMcpStore.getState().getEnabledMcpServersForOrvlet("orvlet");
      await mcpSync.listWorkspaceMcpServerStatuses({ ...target, mcpServers });
      const result = await mcpSync.listWorkspaceMcpApps(target);
      setList({ status: "ready", apps: result.apps, connectedServers: result.connectedServers });
    } catch (error) {
      logger.warn("[mcp-apps] listing failed", { error: error instanceof Error ? error.message : String(error) });
      setList({ status: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [mcpSync, workspaceIdentity, workspacePath]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const source = useMemo<McpAppSource | null>(() => {
    if (!open || !workspacePath) return null;
    const target = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
    return {
      key: `${workspaceKey}:${open.serverName}:${open.toolName}`,
      workspaceKey,
      serverName: open.serverName,
      toolName: open.toolName,
      resourceUri: open.resourceUri,
      readResource: async (uri) => {
        if (!mcpSync.readWorkspaceMcpAppResource) throw new Error("MCP Apps are not available in this window");
        return mcpSync.readWorkspaceMcpAppResource({ ...target, serverName: open.serverName, uri });
      },
      callTool: async (name, args) => {
        if (!mcpSync.callWorkspaceMcpAppTool) throw new Error("MCP Apps are not available in this window");
        const request = { ...target, serverName: open.serverName, toolName: name, arguments: args };
        let outcome = await mcpSync.callWorkspaceMcpAppTool({ ...request, confirmed: false });
        if (outcome.outcome === "confirm") {
          const allowed = await confirm({
            title: `Allow ${open.serverName} to run ${name}?`,
            description: "The app asked to run this tool. It runs once; project rules are managed in Settings.",
            confirmLabel: "Run once",
          });
          if (!allowed) return { content: [{ type: "text", text: "The user did not run the tool." }], isError: true };
          outcome = await mcpSync.callWorkspaceMcpAppTool({ ...request, confirmed: true });
        }
        if (outcome.outcome === "denied") return { content: [{ type: "text", text: outcome.message }], isError: true };
        if (outcome.outcome === "done") return contentFromResult(outcome.result);
        return { content: [{ type: "text", text: "The tool call was not run." }], isError: true };
      },
      toolData: { input: {}, result: null, standalone: true },
      // Row 1538: instance state, full screen and file export; no task, so no model context.
      stateful: {
        instance: {
          workspaceKey,
          remoteSessionId: null,
          taskId: null,
          toolCallId: null,
          serverName: open.serverName,
          resourceUri: open.resourceUri,
        },
        modelContextWorkspacePath: null,
      },
    };
  }, [confirm, mcpSync, open, workspaceIdentity, workspaceKey, workspacePath]);

  if (!platform?.artifacts) {
    return (
      <SettingsSubsection title="MCP Apps" description="MCP Apps open in the desktop app, where their sandbox is available.">
        <p className="text-ui-sm text-foreground-subtle">Not available in this window.</p>
      </SettingsSubsection>
    );
  }

  if (open && source) {
    return (
      <div className="flex h-[70vh] min-h-96 flex-col overflow-hidden rounded-xl border border-border" data-testid="mcp-apps-page-open">
        <div className="flex items-center gap-2 border-b border-border px-2 py-1.5">
          <Button size="sm" variant="ghost" onClick={() => setOpen(null)} data-testid="mcp-apps-back">
            <ArrowLeftIcon className="size-3.5" />
            All apps
          </Button>
          <span className="truncate text-ui-sm text-foreground-subtle" title={`${open.title ?? open.toolName} · ${open.serverName}`}>
            {open.title ?? open.toolName} · {open.serverName}
          </span>
        </div>
        <div className="min-h-0 flex-1">
          <McpAppFrame source={source} approvalText={PAGE_APPROVAL_TEXT} />
        </div>
      </div>
    );
  }

  const groups = new Map<string, OrvletMcpAppEntry[]>();
  if (list.status === "ready") {
    for (const app of list.apps) groups.set(app.serverName, [...(groups.get(app.serverName) ?? []), app]);
  }
  return (
    <div className="space-y-6" data-testid="mcp-apps-page">
      <p className="text-ui-base leading-6 text-foreground-subtle">
        Interactive apps that your connected MCP servers provide. They open here without a task, in the same isolated
        sandbox as in chat, with no network access. An app&apos;s tool calls ask you first unless a project allow rule
        covers them.
      </p>
      <SettingsSubsection title="Available apps">
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <p className="min-w-0 text-ui-base text-foreground-subtle">
            {!workspacePath
              ? "Open a project to list the apps of its MCP servers."
              : list.status === "ready"
                ? `${list.apps.length} app(s) from ${list.connectedServers} connected server(s).`
                : list.status === "error"
                  ? `Could not list apps: ${list.message}`
                  : "Looking for apps…"}
          </p>
          <Button size="sm" variant="outline" onClick={() => void refresh()} disabled={!workspacePath || list.status === "loading"}>
            <RefreshCwIcon className="size-3.5" />
            Refresh
          </Button>
        </div>
        {list.status === "ready" && list.apps.length === 0 ? (
          <p className="border-t border-border px-4 py-3 text-ui-base text-foreground-subtle" data-testid="mcp-apps-empty">
            {list.connectedServers === 0
              ? "No MCP server is connected. Add or turn on servers in Settings → MCP."
              : "None of the connected servers offers an app."}
          </p>
        ) : null}
      </SettingsSubsection>
      {[...groups.entries()].map(([server, apps]) => (
        <SettingsSubsection key={server} title={server}>
          <div className="divide-y divide-border">
            {apps.map((app) => (
              <div key={`${app.serverName}:${app.toolName}`} className="flex items-center gap-3 px-4 py-3" data-testid="mcp-apps-row">
                <AppWindowIcon className="size-4 shrink-0 text-foreground-subtle" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-ui-base text-foreground" title={app.title ?? app.toolName}>
                    {app.title ?? app.toolName}
                  </p>
                  <p className="truncate text-ui-sm text-foreground-subtle" title={app.resourceUri}>
                    {app.description ?? app.resourceUri}
                  </p>
                </div>
                <Button size="sm" variant="outline" onClick={() => setOpen(app)} data-testid="mcp-apps-open">
                  Open
                </Button>
              </div>
            ))}
          </div>
        </SettingsSubsection>
      ))}
    </div>
  );
}
