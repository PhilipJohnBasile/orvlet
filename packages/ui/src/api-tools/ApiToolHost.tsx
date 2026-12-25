/**
 * MCP tools through the Engine API (specs/engine-api-mcp-tools.md): this window's answer to Main's
 * requests. Nothing runs without a claim from Main, which it grants only while the call is pending.
 * The project's allow rules run tools only for keys that opted in; otherwise the user is asked (deny
 * rules still refuse: the agent checks them on every call). A per-key rule counts only while the
 * server still offers what it was made for.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiToolWindowRequest, ApiToolWindowResponse } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ApprovalKeyGuard } from "@/ApprovalKeyGuard.js";
import { logger } from "@/logger.js";
import {
  API_TOOL_DIALOG_SETTLE_MS,
  apiToolApprovals,
  apiToolArgumentsPreview,
  apiToolFingerprint,
  apiToolResultParts,
  findApiToolProject,
  type ApiToolApproval,
} from "./apiToolApprovals.js";

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
}

/** Reopens the oldest approval (the sidebar entry sets it). */
let reopen: (() => void) | null = null;
async function doneParts(result: Record<string, unknown>) {
  const { output, sources, artifacts } = await apiToolResultParts(result);
  return { output, ...(sources.length > 0 ? { sources } : {}), ...(artifacts.length > 0 ? { artifacts } : {}) };
}

export function openApiToolApprovals(): void {
  reopen?.();
}

export function ApiToolHost() {
  const platform = useOptionalPlatform();
  const baseServices = useOptionalBaseWorkspaceServices();
  const { intl } = useOrvletIntl();
  const projects = useAgentManagerProjects(intl.formatMessage({ id: "workspaceSidebar.conversationsSection" }));
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const servicesRef = useRef(baseServices);
  servicesRef.current = baseServices;
  const [approvals, setApprovals] = useState(apiToolApprovals.all());
  const [open, setOpen] = useState(true);
  const [settling, setSettling] = useState(false);

  useEffect(() => apiToolApprovals.subscribe(() => {
    setApprovals(apiToolApprovals.all());
    setOpen(true);
  }), []);
  useEffect(() => {
    reopen = () => setOpen(true);
    return () => {
      reopen = null;
    };
  }, []);
  // A new request in the dialog ignores clicks briefly, so a double click cannot approve it.
  const currentId = approvals[0]?.request.requestId;
  useEffect(() => {
    if (!currentId) return;
    setSettling(true);
    const timer = setTimeout(() => setSettling(false), API_TOOL_DIALOG_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [currentId]);

  const respond = useCallback(
    (response: ApiToolWindowResponse) => {
      apiToolApprovals.remove(response.requestId);
      platform?.respondApiToolRequest?.(response);
    },
    [platform],
  );

  const workspaceOf = (request: ApiToolWindowRequest) => ({
    workspacePath: request.workspace.workspacePath,
    ...(request.workspace.workspaceIdentity ? { workspaceIdentity: request.workspace.workspaceIdentity } : {}),
  });

  /** Runs an approved (or rule-allowed) call once Main grants the claim. */
  const runApproved = useCallback(
    async (approval: Pick<ApiToolApproval, "request" | "fingerprint" | "dropRule">, remember?: "allow") => {
      const { request } = approval;
      apiToolApprovals.remove(request.requestId);
      if (!(await platform?.claimApiToolRequest?.(request.requestId))) return; // timed out or cancelled: nothing runs
      const service = servicesRef.current?.mcpSyncService;
      const extras = {
        ...(remember && approval.fingerprint ? { remember, ruleFingerprint: approval.fingerprint } : {}),
        ...(approval.dropRule ? { dropRule: true } : {}),
      };
      try {
        const result = await service?.callWorkspaceMcpToolFromInspector?.({
          ...workspaceOf(request),
          serverName: request.server,
          toolName: request.tool ?? "",
          arguments: request.arguments ?? {},
          confirmed: true,
        });
        if (!result) respond({ requestId: request.requestId, outcome: "refused", message: "MCP tools are not available here.", ...extras });
        else if (result.outcome === "done") respond({ requestId: request.requestId, outcome: "done", ...(await doneParts(result.result)), ...extras });
        else respond({ requestId: request.requestId, outcome: "refused", message: result.outcome === "denied" ? result.message : "Not run.", ...extras });
      } catch (error) {
        respond({ requestId: request.requestId, outcome: "refused", message: errorText(error), ...extras });
      }
    },
    [platform, respond],
  );

  const handle = useCallback(
    async (request: ApiToolWindowRequest) => {
      if (!findApiToolProject(projectsRef.current, request.workspace)) {
        respond({ requestId: request.requestId, outcome: "not-here" });
        return;
      }
      const service = servicesRef.current?.mcpSyncService;
      try {
        const inspected = await service?.inspectWorkspaceMcpServer?.({ ...workspaceOf(request), serverName: request.server });
        if (!inspected) throw new Error("MCP tools are not available here.");
        if (request.op === "list") {
          respond({
            requestId: request.requestId,
            outcome: "done",
            tools: inspected.tools.slice(0, 256).map((tool) => ({
              name: tool.name,
              ...(tool.description ? { description: tool.description.slice(0, 4_000) } : {}),
              inputSchema: tool.inputSchema,
            })),
          });
          return;
        }
        const fingerprint = await apiToolFingerprint(inspected.tools, request.tool ?? "");
        // A per-key rule counts only for what the server offered when the user made it.
        if (request.allowForKey && request.ruleFingerprint === fingerprint) {
          await runApproved({ request, fingerprint });
          return;
        }
        const dropRule = request.allowForKey;
        if (request.useProjectRules) {
          // The project's rules decide first, under a claim: deny refuses, allow runs it.
          if (!(await platform?.claimApiToolRequest?.(request.requestId))) return;
          const first = await service?.callWorkspaceMcpToolFromInspector?.({
            ...workspaceOf(request),
            serverName: request.server,
            toolName: request.tool ?? "",
            arguments: request.arguments ?? {},
            confirmed: false,
          });
          if (!first) throw new Error("MCP tools are not available here.");
          if (first.outcome !== "confirm") {
            respond({
              requestId: request.requestId,
              ...(first.outcome === "done"
                ? { outcome: "done" as const, ...(await doneParts(first.result)) }
                : { outcome: "refused" as const, message: first.message }),
              ...(dropRule ? { dropRule: true } : {}),
            });
            return;
          }
          platform?.unclaimApiToolRequest?.(request.requestId);
          apiToolApprovals.add({ request, title: first.title, fingerprint, dropRule });
          return;
        }
        apiToolApprovals.add({ request, title: `Use “${request.tool}” from ${request.server}?`, fingerprint, dropRule });
      } catch (error) {
        logger.warn("[api-tools] request failed", error);
        respond({ requestId: request.requestId, outcome: "refused", message: errorText(error) });
      }
    },
    [platform, respond, runApproved],
  );

  useEffect(() => {
    if (!platform?.onApiToolRequest || !platform.reportApiToolHostReady) return;
    const disposers = [
      platform.onApiToolRequest((request) => void handle(request)),
      platform.onApiToolCancel?.((requestId) => apiToolApprovals.remove(requestId)),
    ];
    platform.reportApiToolHostReady();
    return () => {
      for (const dispose of disposers) dispose?.();
    };
  }, [platform, handle]);

  const current: ApiToolApproval | undefined = approvals[0];
  if (!current) return null;
  const { request } = current;
  const answer = (outcome: "deny" | "block") =>
    respond({
      requestId: request.requestId,
      outcome: "refused",
      message: outcome === "block" ? "Tool calls from this key are blocked in Orvlet." : "Denied in Orvlet.",
      ...(outcome === "block" ? { remember: "block" as const } : {}),
      ...(current.dropRule ? { dropRule: true } : {}),
    });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent data-testid="api-tool-approval">
        {/* Answer keys wait for the arming delay (specs/tool-approvals.md); clicks are immediate. */}
        <ApprovalKeyGuard resetKey={current.request.requestId} className="grid gap-4">
        <DialogHeader>
          <DialogTitle>{current.title}</DialogTitle>
          <DialogDescription>
            The API key “{request.keyName}” asks to use “{request.tool}” from {request.server} in {request.workspace.name}.
            Nothing runs until you choose. Unanswered, it is refused after two minutes.
            {current.dropRule ? " This server changed since you allowed the tool for this key, so it asks again." : ""}
          </DialogDescription>
        </DialogHeader>
        <pre className="max-h-64 overflow-auto rounded-md bg-surface px-3 py-2 text-ui-sm text-foreground">
          {apiToolArgumentsPreview(request.arguments)}
        </pre>
        {approvals.length > 1 ? (
          <p className="text-ui-xs text-foreground-subtle">{approvals.length - 1} more waiting.</p>
        ) : null}
        <DialogFooter className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={settling} onClick={() => answer("block")} data-testid="api-tool-block">
            Block this key's tools
          </Button>
          <Button type="button" variant="outline" disabled={settling} onClick={() => answer("deny")} data-testid="api-tool-deny">
            Deny
          </Button>
          <Button type="button" variant="outline" disabled={settling} onClick={() => void runApproved(current, "allow")} data-testid="api-tool-allow-key">
            Allow for this key
          </Button>
          <Button type="button" disabled={settling} onClick={() => void runApproved(current)} data-testid="api-tool-allow-once">
            Allow once
          </Button>
        </DialogFooter>
        </ApprovalKeyGuard>
      </DialogContent>
    </Dialog>
  );
}
