// `projects.*`, `theme.*` for `orvlet project`, `orvlet theme`, `orvlet open` and `orvlet app`
// (specs/project-theme-cli.md). Main resolves which window holds the project and relays; the window
// owns the tab list and the settings. Nothing here reads or writes a folder's files. Electron-free.
import { mkdir, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative } from "node:path";
import { taskFolderBaseBranchName } from "@orvlet/shared/task-folders";
import { mcpBridgeError, type McpBridgeClientInfo, type McpBridgeParams, type McpBridgeWorkspace } from "@orvlet/shared/mcp-bridge";
import type { McpBridgeRelay } from "./mcpBridgeRelay.js";
import { McpBridgeRequestError } from "./mcpBridgeServer.js";

/** What the approval sheet shows for a change an agent asked for. */
export interface McpBridgeProjectApproval {
  client: McpBridgeClientInfo;
  /** One sentence: what will happen. */
  action: string;
  detail: string;
}

type Deps = {
  relay: Pick<McpBridgeRelay, "windows" | "ask">;
  /** Shows the approval sheet on a window; true only for the first button. Absent: agent requests are refused. */
  confirmProject?(windowId: number, request: McpBridgeProjectApproval, signal: AbortSignal): Promise<boolean>;
  workspaces(signal: AbortSignal): Promise<Array<{ windowId: number; workspace: McpBridgeWorkspace }>>;
  focusWindow?(windowId: number): void;
  log(message: string): void;
};

const refuse = (code: Parameters<typeof mcpBridgeError>[0], message: string): never => {
  throw new McpBridgeRequestError(mcpBridgeError(code, message));
};

const canonical = async (path: string) => await realpath(path).catch(() => path);

async function relayTo(deps: Deps, windowId: number, method: Parameters<Deps["relay"]["ask"]>[1], params: unknown, signal: AbortSignal) {
  const outcome = await deps.relay.ask(windowId, method, params, signal);
  if (!outcome.ok) throw new McpBridgeRequestError(outcome.error);
  return outcome.result;
}

/** The local projects of every window, with their canonical folders. A remote project never matches a path. */
async function localProjects(deps: Deps, signal: AbortSignal) {
  const out: Array<{ windowId: number; workspace: McpBridgeWorkspace; folder: string }> = [];
  for (const entry of await deps.workspaces(signal)) {
    if (entry.workspace.remote || entry.workspace.noProject) continue;
    out.push({ ...entry, folder: await canonical(entry.workspace.workspace) });
  }
  return out;
}

export async function addProjectThroughBridge(deps: Deps, request: McpBridgeParams<"projects.add">, signal: AbortSignal) {
  const folder = await canonical(request.path);
  const info = await stat(folder).catch(() => null);
  if (!info?.isDirectory()) refuse("invalid_params", "That path is not a folder on this Mac.");
  const existing = (await localProjects(deps, signal)).find((entry) => entry.folder === folder);
  // The same folder is the same project: never a second entry, and a path alone never matches a remote one.
  if (existing) return { workspace: existing.workspace.workspace, name: existing.workspace.name, added: false };
  const windowId = deps.relay.windows()[0];
  if (windowId === undefined) refuse("unavailable", "No Orvlet window is open.");
  const result = await relayTo(deps, windowId as number, "projects.add", { path: folder }, signal);
  deps.log("[mcp-bridge] project added");
  return result;
}

export async function projectActionThroughBridge(
  deps: Deps,
  method: "projects.rename" | "projects.remove",
  request: { workspace: string },
  signal: AbortSignal,
) {
  const target = (await deps.workspaces(signal)).find((entry) => entry.workspace.workspace === request.workspace);
  if (!target || target.workspace.noProject) refuse("not_found", "No open project has this id.");
  const result = await relayTo(deps, target!.windowId, method, request, signal);
  deps.log(`[mcp-bridge] ${method}`);
  return result;
}

export async function openProjectThroughBridge(deps: Deps, request: McpBridgeParams<"projects.open">, signal: AbortSignal) {
  const projects = await localProjects(deps, signal);
  let match: (typeof projects)[number] | undefined;
  if (request.workspace !== undefined && request.path === undefined) {
    match = (await deps.workspaces(signal))
      .filter((entry) => !entry.workspace.noProject && entry.workspace.workspace === request.workspace)
      .map((entry) => ({ ...entry, folder: entry.workspace.workspace }))[0];
  } else if (request.path !== undefined) {
    const folder = await canonical(request.path);
    // The project that contains the path; the deepest one wins when projects nest.
    let best = -1;
    for (const entry of projects) {
      const rel = relative(entry.folder, folder);
      if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;
      if (entry.folder.length > best) {
        best = entry.folder.length;
        match = entry;
      }
    }
  }
  if (!match) refuse("not_found", "No open project contains this folder. Add it with `orvlet project add <path>` first.");
  const found = match!;
  const result = await relayTo(
    deps,
    found.windowId,
    "projects.open",
    {
      workspace: found.workspace.workspace,
      ...(request.newTask ? { newTask: true } : {}),
      ...(request.trackedFolders ? { trackedFolders: request.trackedFolders } : {}),
      ...(request.repositories ? { repositories: request.repositories } : {}),
    },
    signal,
  );
  deps.focusWindow?.(found.windowId);
  deps.log("[mcp-bridge] project opened");
  return result;
}

export async function themeThroughBridge(
  deps: Deps,
  method: "theme.read" | "theme.set" | "theme.clear",
  params: unknown,
  signal: AbortSignal,
) {
  const windowId = deps.relay.windows()[0];
  if (windowId === undefined) refuse("unavailable", "No Orvlet window is open.");
  return await relayTo(deps, windowId as number, method, params, signal);
}

type TaskFolderMethod = "taskFolders.list" | "taskFolders.create" | "taskFolders.attach" | "taskFolders.restore" | "taskFolders.rewind";

type ProjectMethod =
  | "projects.add" | "projects.create" | "projects.clone" | "projects.rename" | "projects.remove" | "projects.open"
  | TaskFolderMethod
  | "theme.read" | "theme.set" | "theme.clear";

const APPROVAL_TIMEOUT_MS = 50_000;

/** An agent's request changes nothing until the user approves it in a native sheet (the CLI is the user's own command). */
async function approveAgentRequest(deps: Deps, method: ProjectMethod, params: Record<string, unknown>, client: McpBridgeClientInfo, signal: AbortSignal, ownerWindowId?: number) {
  const target = String(params.path ?? params.url ?? params.workspace ?? "");
  const base = typeof params.baseBranch === "string" ? taskFolderBaseBranchName(params.baseBranch) : "HEAD";
  const fetchNotice = params.startFromOrigin === true && base !== "HEAD" ? "Git will try to fetch this base from origin." : "Git will not fetch from origin.";
  const verbs: Partial<Record<ProjectMethod, [string, string]>> = {
    "projects.add": ["add this folder as a project", "The folder is only added to Orvlet's project list."],
    "projects.create": ["create this new folder and add it as a project", "A new empty folder is created; nothing else on disk changes."],
    "projects.clone": ["clone this repository into a new folder and add it as a project", "Git runs with your own credentials; no password is asked for."],
    "projects.rename": ["rename this project", "Only the name shown in Orvlet changes."],
    "projects.remove": ["remove this project from Orvlet", "Its files and saved task history are not touched."],
    "taskFolders.create": [
      "create a task folder",
      `Create task ${String(params.taskId)} on branch ${String(params.branch)} in ${Array.isArray(params.repositories) ? params.repositories.map((path) => JSON.stringify(path)).join(", ") : "every tracked repository"}. Base branch ${base}. ${fetchNotice} An approved custom layout may run.`,
    ],
    "taskFolders.attach": [
      "add a repository to a task folder",
      `${String(params.repositoryPath ?? "")} gets a new Git worktree in task folder ${String(params.taskId ?? "")}.`,
    ],
    "taskFolders.restore": [
      "restore a task folder's missing checkouts",
      `Missing Git worktrees of task folder ${String(params.taskId ?? "")} are created again; existing ones are not touched.`,
    ],
    "taskFolders.rewind": [
      "rewind a task folder",
      `Each clean checkout of task folder ${String(params.taskId ?? "")} is reset to its checkpoint; a checkout with changes is skipped.`,
    ],
  };
  const verb = verbs[method];
  const windowId = ownerWindowId ?? deps.relay.windows()[0];
  if (!verb || !deps.confirmProject || windowId === undefined) refuse("unavailable", "Orvlet cannot ask you about this change right now. Nothing was changed.");
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), APPROVAL_TIMEOUT_MS);
  const onAbort = () => timeout.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const approved = await deps.confirmProject!(windowId as number, { client, action: `Allow ${client.name || "an app"} to ${verb![0]}?`, detail: `${target}\n\n${verb![1]}` }, timeout.signal);
    if (!approved || timeout.signal.aborted || signal.aborted) refuse("refused", timeout.signal.aborted ? "Nobody approved the change in Orvlet. Nothing was changed." : "The user did not approve the change in Orvlet. Nothing was changed.");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

export async function createProjectThroughBridge(deps: Deps, request: McpBridgeParams<"projects.create">, signal: AbortSignal) {
  const info = await stat(request.path).catch(() => null);
  if (info && !(info.isDirectory() && (await readdir(request.path)).length === 0)) refuse("invalid_params", "That path already exists and is not an empty folder.");
  const parent = await stat(dirname(request.path)).catch(() => null);
  if (!parent?.isDirectory()) refuse("invalid_params", "The parent folder does not exist.");
  await mkdir(request.path, { recursive: false }).catch(() => undefined);
  return await addProjectThroughBridge(deps, { path: request.path }, signal);
}

export async function cloneProjectThroughBridge(deps: Deps, request: McpBridgeParams<"projects.clone">, signal: AbortSignal) {
  const parent = await stat(dirname(request.path)).catch(() => null);
  if (!parent?.isDirectory()) refuse("invalid_params", "The destination's parent folder does not exist.");
  const windowId = deps.relay.windows()[0];
  if (windowId === undefined) refuse("unavailable", "No Orvlet window is open.");
  return await relayTo(deps, windowId as number, "projects.clone", { url: request.url, path: request.path }, signal);
}

export async function handleProjectBridgeMethod(deps: Deps, method: ProjectMethod, params: unknown, client: McpBridgeClientInfo, signal: AbortSignal) {
  const record = (params ?? {}) as Record<string, unknown>;
  if (!method.startsWith("taskFolders.") && record.viaAgent === true) await approveAgentRequest(deps, method, record, client, signal);
  // The flag only selects the approval; windows never see it.
  const { viaAgent: _viaAgent, ...clean } = record;
  switch (method) {
    case "projects.add":
      return await addProjectThroughBridge(deps, clean as McpBridgeParams<"projects.add">, signal);
    case "projects.create":
      return await createProjectThroughBridge(deps, clean as McpBridgeParams<"projects.create">, signal);
    case "projects.clone":
      return await cloneProjectThroughBridge(deps, clean as McpBridgeParams<"projects.clone">, signal);
    case "projects.rename":
    case "projects.remove":
      return await projectActionThroughBridge(deps, method, clean as { workspace: string }, signal);
    case "taskFolders.list":
    case "taskFolders.create":
    case "taskFolders.attach":
    case "taskFolders.restore":
    case "taskFolders.rewind": {
      const owner = async () => (await deps.workspaces(signal))
        .find((entry) => !entry.workspace.noProject && entry.workspace.workspace === clean.workspace);
      const target = await owner();
      if (!target) return refuse("not_found", "No open project has this id.");
      if (signal.aborted) return refuse("unavailable", "The request was cancelled.");
      if (record.viaAgent === true) {
        await approveAgentRequest(deps, method, record, client, signal, target.windowId);
        if ((await owner())?.windowId !== target.windowId) return refuse("unavailable", "The project window changed. Nothing was started.");
      }
      if (signal.aborted) return refuse("unavailable", "The request was cancelled.");
      const timeout = 120_000;
      const outcome = await deps.relay.ask(target.windowId, method, clean, signal, undefined, Date.now() + timeout, timeout);
      if (!outcome.ok) throw new McpBridgeRequestError(outcome.error);
      return outcome.result;
    }
    case "projects.open":
      return await openProjectThroughBridge(deps, clean as McpBridgeParams<"projects.open">, signal);
    default:
      return await themeThroughBridge(deps, method, clean, signal);
  }
}
