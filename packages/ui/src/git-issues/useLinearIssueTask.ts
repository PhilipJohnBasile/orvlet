// The Linear tab of the Issue task dialog (specs/linear-issue-tasks.md). Linear is read with the
// Local Host's key (base services) or through the workspace Host's Linear MCP server; the worktree
// and the task belong to the workspace's owning Host, routed by path, identity and session.
import { useEffect, useMemo, useRef, useState } from "react";
import {
  createLinearMcpSource,
  linearBranchSlug,
  type LinearIssuePage,
  type LinearIssuePreview,
  type LinearMcpToolPort,
  type LinearTaskSource,
} from "@orvlet/shared/linear-issues";
import { useBaseWorkspaceServices, useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { reportWorktreeFolderTrust, reportWorktreeSetup } from "@/git-action-menu/worktreeEnvironmentFeedback.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import type { IssueTaskReady } from "./issueTask.js";
import { prepareLinearIssueTaskInDialog, type LinearIssueSourcePort } from "./linearIssueTask.js";

export type LinearSourceKind = "api" | "mcp";

interface PendingRunOnce {
  title: string;
  resolve(run: boolean): void;
}

export function useLinearIssueTask(target: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string }) {
  const resolution = useWorkspaceServicesResolution(target.workspacePath, target.remoteSessionId, target.workspaceIdentity);
  const base = useBaseWorkspaceServices();
  const linearService = base.linearService;
  const remoteTarget = useRemoteWorkspaceSessionStore((state) =>
    resolution.remoteSessionId ? state.sessionsById[resolution.remoteSessionId]?.target : undefined);
  const [sourceKind, setSourceKind] = useState<LinearSourceKind>("api");
  const [serverName, setServerName] = useState("linear");
  const [label, setLabel] = useState("");
  const [teamKey, setTeamKey] = useState("");
  const [page, setPage] = useState<LinearIssuePage | null>(null);
  const [cursors, setCursors] = useState<string[]>([]);
  const [preview, setPreview] = useState<LinearIssuePreview | null>(null);
  const [branchSlug, setBranchSlug] = useState("");
  const [baseRef, setBaseRef] = useState("HEAD");
  const [instruction, setInstruction] = useState("Implement the selected Linear issue and explain the changes.");
  const [ready, setReady] = useState<IssueTaskReady | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requested, setRequested] = useState(false);
  const [runOnce, setRunOnce] = useState<PendingRunOnce | null>(null);
  const [keySaved, setKeySaved] = useState<boolean | null>(null);
  const generation = useRef(0);
  const busy = useRef(false);
  const launchAccepted = useRef(false);

  useEffect(() => {
    let live = true;
    void linearService?.getKeyStatus().then((status) => { if (live) setKeySaved(status.saved); }).catch(() => { if (live) setKeySaved(null); });
    return () => { live = false; };
  }, [linearService]);

  function reset() {
    generation.current += 1;
    setPage(null); setCursors([]); setPreview(null); setError(null);
    runOnce?.resolve(false); setRunOnce(null);
  }
  useEffect(() => {
    generation.current += 1;
    setPage(null); setCursors([]); setPreview(null);
    return () => { generation.current += 1; };
  }, [resolution.services, resolution.remoteSessionId, remoteTarget]);

  const workspace = useMemo(() => ({
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
  }), [target.workspacePath, target.workspaceIdentity]);

  // The workspace Host's MCP inspector call, so the project's MCP rules decide (deny, allow or ask).
  const mcp = useMemo(() => {
    const sync = resolution.services.mcpSyncService;
    const name = serverName.trim();
    const port: LinearMcpToolPort = {
      async listTools() {
        const inspected = await sync.inspectWorkspaceMcpServer?.({ ...workspace, serverName: name });
        if (!inspected) throw new Error("MCP tools are not available for this workspace.");
        return inspected.tools.map((tool) => tool.name);
      },
      async callTool(toolName, args, options) {
        const call = sync.callWorkspaceMcpToolFromInspector;
        if (!call) throw new Error("MCP tools are not available for this workspace.");
        let result = await call({ ...workspace, serverName: name, toolName, arguments: args, confirmed: options.confirmed });
        if (result.outcome === "confirm") {
          const title = result.title;
          const run = await new Promise<boolean>((resolve) => setRunOnce({ title, resolve }));
          setRunOnce(null);
          if (!run) throw new Error("Not run.");
          result = await call({ ...workspace, serverName: name, toolName, arguments: args, confirmed: true });
        }
        if (result.outcome === "denied") throw new Error(result.message);
        if (result.outcome !== "done") throw new Error("Not run.");
        return result.result;
      },
    };
    return createLinearMcpSource(port);
  }, [resolution.services, serverName, workspace]);

  const source: LinearTaskSource = sourceKind === "mcp" ? { kind: "mcp", serverName: serverName.trim() } : { kind: "api" };
  const sourcePort: LinearIssueSourcePort | null = sourceKind === "mcp"
    ? { source, prepare: (reviewed, text) => mcp.prepare(reviewed, text) }
    : linearService
      ? { source, prepare: (reviewed, text) => linearService.prepareTask({ identifier: reviewed.identifier, digest: reviewed.digest, instruction: text }) }
      : null;
  const available = sourceKind === "mcp" ? Boolean(serverName.trim()) : Boolean(linearService);

  async function read<T>(operation: () => Promise<T>, accept: (value: T) => void) {
    if (busy.current || !resolution.rpcReady || !available) return;
    const current = ++generation.current;
    busy.current = true; setPending(true); setError(null);
    try { const value = await operation(); if (generation.current === current) accept(value); }
    catch (failure) { if (generation.current === current) setError(getErrorMessage(failure)); }
    finally { busy.current = false; if (generation.current === current) setPending(false); }
  }

  function listPage(after?: string) {
    const params = { ...(label.trim() ? { label: label.trim() } : {}), ...(teamKey.trim() ? { teamKey: teamKey.trim() } : {}), ...(after ? { after } : {}) };
    return sourceKind === "mcp" ? mcp.listIssues(params) : linearService!.listIssues(params);
  }

  function launch(value: IssueTaskReady) {
    if (launchAccepted.current) return;
    if (requestStartSuggestedTask(value.launch)) { launchAccepted.current = true; setRequested(true); setError(null); }
    else setError(`The worktree is kept at ${value.created.worktreePath}. Task opening was not accepted; retry opening it below.`);
  }

  async function create() {
    if (busy.current || !preview || !resolution.rpcReady || !sourcePort) return;
    if (ready) { launch(ready); return; }
    const current = ++generation.current;
    busy.current = true; setPending(true); setError(null);
    try {
      const value = await prepareLinearIssueTaskInDialog({
        source: sourcePort,
        git: resolution.services.gitService,
        ...(linearService ? { links: linearService } : {}),
      }, {
        ...workspace,
        reviewed: preview, branchSlug, baseRef, instruction,
        isRemoteTarget: resolution.isRemoteTarget,
        ...(resolution.remoteSessionId ? { remoteSessionId: resolution.remoteSessionId } : {}),
        ...(remoteTarget ? { remoteTarget } : {}),
      }, () => generation.current === current);
      if (generation.current !== current) return;
      setReady(value);
      reportWorktreeFolderTrust(value.created);
      reportWorktreeSetup(value.created, resolution.services.environmentService);
      launch(value);
    } catch (failure) { if (generation.current === current) setError(getErrorMessage(failure)); }
    finally { busy.current = false; if (generation.current === current) setPending(false); }
  }

  return {
    sourceKind, serverName, label, teamKey, page, preview, branchSlug, baseRef, instruction, ready, pending, error, requested, runOnce, keySaved, available,
    rpcReady: resolution.rpcReady,
    hasPrevious: cursors.length > 0,
    isRemote: resolution.isRemoteTarget || Boolean(target.workspaceIdentity?.trim()),
    setSourceKind(value: LinearSourceKind) { reset(); setSourceKind(value); },
    setServerName(value: string) { reset(); setServerName(value); },
    setLabel, setTeamKey, setBranchSlug, setBaseRef, setInstruction,
    answerRunOnce(run: boolean) { runOnce?.resolve(run); setRunOnce(null); },
    load() { setPreview(null); setCursors([]); return read(() => listPage(), setPage); },
    next() {
      if (!page?.endCursor) return;
      const after = page.endCursor;
      setPreview(null);
      return read(() => listPage(after), (value) => { setCursors((previous) => [...previous, after]); setPage(value); });
    },
    previous() {
      const stack = cursors.slice(0, -1);
      const after = stack.at(-1);
      setPreview(null);
      return read(() => listPage(after), (value) => { setCursors(stack); setPage(value); });
    },
    select(identifier: string) {
      setPreview(null);
      return read(() => (sourceKind === "mcp" ? mcp.previewIssue(identifier) : linearService!.previewIssue({ identifier })), (value) => {
        setPreview(value); setBranchSlug(linearBranchSlug(value));
      });
    },
    create,
  };
}
