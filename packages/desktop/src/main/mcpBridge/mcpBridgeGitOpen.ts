// `git.open` for `orvlet git` (specs/git-cli-open.md): Main finds the window whose local project is
// the repository (compared by canonical folder) and relays the request under that project's own
// path; the first window that opens it is focused. Main keeps no repository state. Electron-free.
import { realpath } from "node:fs/promises";
import { mcpBridgeError, type McpBridgeError, type McpBridgeParams, type McpBridgeWorkspace } from "@orvlet/shared/mcp-bridge";
import type { McpBridgeRelay } from "./mcpBridgeRelay.js";
import { McpBridgeRequestError } from "./mcpBridgeServer.js";

const refuse = (error: McpBridgeError): never => {
  throw new McpBridgeRequestError(error);
};

export async function openGitViewThroughBridge(
  deps: {
    relay: Pick<McpBridgeRelay, "windows" | "ask">;
    workspaces(signal: AbortSignal): Promise<Array<{ windowId: number; workspace: McpBridgeWorkspace }>>;
    focusWindow?(windowId: number): void;
    log(message: string): void;
  },
  request: McpBridgeParams<"git.open">,
  signal: AbortSignal,
): Promise<{ opened: true }> {
  const windows = deps.relay.windows();
  if (windows.length === 0) refuse(mcpBridgeError("unavailable", "No Orvlet window is open."));
  // The CLI sends canonical folders (/private/var/…); a project may be open under a symlinked path.
  const canonical = async (path: string) => await realpath(path).catch(() => path);
  const wanted = new Set([await canonical(request.workspace), await canonical(request.cwd)]);
  const matched: Array<{ windowId: number; workspace: string }> = [];
  for (const entry of (await deps.workspaces(signal)).filter((item) => !item.workspace.remote)) {
    if (wanted.has(await canonical(entry.workspace.workspace))) matched.push({ windowId: entry.windowId, workspace: entry.workspace.workspace });
  }
  const targets = matched.length > 0 ? matched : windows.map((windowId) => ({ windowId, workspace: request.workspace }));
  for (const { windowId, workspace } of targets) {
    const sameRoot = (await canonical(workspace)) === (await canonical(request.workspace));
    const outcome = await deps.relay.ask(windowId, "git.open", sameRoot ? { ...request, workspace } : { ...request, cwd: workspace }, signal);
    if (outcome.ok) {
      deps.focusWindow?.(windowId);
      deps.log("[mcp-bridge] git view opened");
      return { opened: true };
    }
    if (outcome.error.code !== "not_found") refuse(outcome.error);
  }
  return refuse(mcpBridgeError("not_found", "Open this repository in Orvlet first. Orvlet does not open folders for other apps."));
}
